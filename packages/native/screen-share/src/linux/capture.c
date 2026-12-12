// Run the non-realtime PipeWire loop on the encoder thread. A single dequeued
// buffer can be waiting; data and fds are never read after it is requeued.
#include "frame.h"
#include <dlfcn.h>
#include <pthread.h>
#include <unistd.h>
#include <pipewire/pipewire.h>
#include <spa/param/video/format-utils.h>

#define PW_API(X) \
    X(init) X(loop_new) X(loop_destroy) X(context_new) X(context_destroy) X(context_connect) \
    X(context_connect_fd) X(core_disconnect) X(properties_new) X(proxy_destroy) X(stream_new) \
    X(stream_add_listener) X(stream_connect) X(stream_destroy) X(stream_dequeue_buffer) \
    X(stream_queue_buffer) X(stream_update_params)
#define DECLARE(name) __typeof__(&pw_##name) name;
static struct {
    PW_API(DECLARE)
    bool loaded;
} pw;
static pthread_once_t once = PTHREAD_ONCE_INIT;
static void load(void) {
    void *lib = dlopen("libpipewire-0.3.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!lib)
        return;
#define LOAD(name) \
    if (!(pw.name = dlsym(lib, "pw_" #name))) \
        return;
    PW_API(LOAD)
    pw.init(NULL, NULL);
    pw.loaded = true;
}

struct capture {
    struct pw_loop *loop;
    struct pw_context *context;
    struct pw_core *core;
    struct pw_stream *stream;
    struct pw_registry *registry;
    struct spa_hook registry_listener;
    uint32_t source;
    struct spa_hook core_listener, listener;
    struct spa_video_info_raw info;
    struct pw_buffer *latest;
    uint32_t fps;
    bool connected, ended, ready;
};

static void core_info(void *data, const struct pw_core_info *info) {
    (void)info;
    ((struct capture *)data)->connected = true;
}
static void core_error(void *data, uint32_t id, int seq, int res, const char *message) {
    (void)seq;
    (void)res;
    (void)message;
    if (id == PW_ID_CORE)
        ((struct capture *)data)->ended = true;
}
static const struct pw_core_events events = {.version = PW_VERSION_CORE_EVENTS, .info = core_info, .error = core_error};

void capture_close(struct capture *c) {
    if (!c)
        return;
    if (c->stream)
        pw.stream_destroy(c->stream);
    if (c->registry)
        pw.proxy_destroy((struct pw_proxy *)c->registry);
    if (c->core)
        pw.core_disconnect(c->core);
    if (c->context)
        pw.context_destroy(c->context);
    if (c->loop) {
        pw_loop_leave(c->loop);
        pw.loop_destroy(c->loop);
    }
    free(c);
}
static struct capture *connect_core(int fd) {
    pthread_once(&once, load);
    struct capture *c = pw.loaded ? calloc(1, sizeof(*c)) : NULL;
    if (c && (c->loop = pw.loop_new(NULL))) {
        pw_loop_enter(c->loop);
        c->context = pw.context_new(c->loop, NULL, 0);
    }
    if (!c || !c->context) {
        if (fd >= 0)
            close(fd);
        capture_close(c);
        return NULL;
    }
    c->core = fd >= 0 ? pw.context_connect_fd(c->context, fd, NULL, 0) : pw.context_connect(c->context, NULL, 0);
    if (!c->core) {
        capture_close(c);
        return NULL;
    }
    pw_core_add_listener(c->core, &c->core_listener, &events, c);
    return c;
}
int capture_probe(void) {
    struct capture *c = connect_core(-1);
    if (!c)
        return pw.loaded ? 0 : -1;
    for (int i = 0; i < 64 && !c->connected && !c->ended; ++i)
        if (pw_loop_iterate(c->loop, 25) < 0)
            break;
    int connected = c->connected && !c->ended;
    capture_close(c);
    return connected;
}

static const struct {
    uint32_t spa, drm;
} formats[] = {
    {SPA_VIDEO_FORMAT_BGRx, DRM_FORMAT_XRGB8888},          {SPA_VIDEO_FORMAT_BGRA, DRM_FORMAT_ARGB8888},
    {SPA_VIDEO_FORMAT_RGBx, DRM_FORMAT_XBGR8888},          {SPA_VIDEO_FORMAT_RGBA, DRM_FORMAT_ABGR8888},
    {SPA_VIDEO_FORMAT_xRGB_210LE, DRM_FORMAT_XRGB2101010}, {SPA_VIDEO_FORMAT_xBGR_210LE, DRM_FORMAT_XBGR2101010},
    {SPA_VIDEO_FORMAT_ARGB_210LE, DRM_FORMAT_ARGB2101010}, {SPA_VIDEO_FORMAT_ABGR_210LE, DRM_FORMAT_ABGR2101010},
};

static int offer(struct capture *c, struct graphics *gl, bool va, uint32_t node, bool initial) {
    uint8_t storage[16384];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(storage, sizeof(storage));
    const struct spa_pod *params[SPA_N_ELEMENTS(formats) + 1];
    unsigned n = 0;
    // Offer each importable format with its actual modifiers before the SHM
    // formats. The producer is the allocator and makes the final choice.
    for (unsigned i = 0; i <= SPA_N_ELEMENTS(formats); ++i) {
        bool dma = i < SPA_N_ELEMENTS(formats);
        uint64_t mods[64] = {DRM_FORMAT_MOD_LINEAR, DRM_FORMAT_MOD_INVALID};
        int count = 0;
        if (dma) {
            count = gl ? gl_modifiers(gl, formats[i].drm, mods, SPA_N_ELEMENTS(mods)) : va && i < 4 ? 2 : 0;
            if (count < 1)
                continue;
        }
        struct spa_pod_frame obj, choice;
        spa_pod_builder_push_object(&b, &obj, SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat);
        spa_pod_builder_add(&b, SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video), SPA_FORMAT_mediaSubtype,
                            SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw), 0);
        if (dma) {
            spa_pod_builder_add(&b, SPA_FORMAT_VIDEO_format, SPA_POD_Id(formats[i].spa), 0);
            spa_pod_builder_prop(&b, SPA_FORMAT_VIDEO_modifier,
                                 SPA_POD_PROP_FLAG_MANDATORY | SPA_POD_PROP_FLAG_DONT_FIXATE);
            spa_pod_builder_push_choice(&b, &choice, SPA_CHOICE_Enum, 0);
            spa_pod_builder_long(&b, mods[0]);
            for (int j = 0; j < count; ++j)
                spa_pod_builder_long(&b, mods[j]);
        } else {
            spa_pod_builder_prop(&b, SPA_FORMAT_VIDEO_format, 0);
            spa_pod_builder_push_choice(&b, &choice, SPA_CHOICE_Enum, 0);
            spa_pod_builder_id(&b, formats[0].spa);
            for (unsigned j = 0; j < SPA_N_ELEMENTS(formats); ++j)
                spa_pod_builder_id(&b, formats[j].spa);
        }
        spa_pod_builder_pop(&b, &choice);
        spa_pod_builder_add(
            &b, SPA_FORMAT_VIDEO_size,
            SPA_POD_CHOICE_RANGE_Rectangle(&SPA_RECTANGLE(1920, 1080), &SPA_RECTANGLE(1, 1),
                                           &SPA_RECTANGLE(16384, 16384)),
            SPA_FORMAT_VIDEO_framerate,
            SPA_POD_CHOICE_RANGE_Fraction(&SPA_FRACTION(c->fps, 1), &SPA_FRACTION(0, 1), &SPA_FRACTION(c->fps, 1)),
            SPA_FORMAT_VIDEO_maxFramerate,
            SPA_POD_CHOICE_RANGE_Fraction(&SPA_FRACTION(c->fps, 1), &SPA_FRACTION(1, 1), &SPA_FRACTION(c->fps, 1)), 0);
        params[n++] = spa_pod_builder_pop(&b, &obj);
    }
    if (initial)
        return pw.stream_connect(
            c->stream, PW_DIRECTION_INPUT, node,
            PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS | PW_STREAM_FLAG_DONT_RECONNECT, params, n);
    return pw.stream_update_params(c->stream, params, n);
}

static void state(void *data, enum pw_stream_state old, enum pw_stream_state now, const char *error) {
    (void)error;
    struct capture *c = data;
    if (now == PW_STREAM_STATE_ERROR || (now == PW_STREAM_STATE_UNCONNECTED && old != now))
        c->ended = true;
}
static void release(struct capture *c) {
    if (c->latest)
        pw.stream_queue_buffer(c->stream, c->latest);
    c->latest = NULL;
}
static void format(void *data, uint32_t id, const struct spa_pod *param) {
    struct capture *c = data;
    if (id != SPA_PARAM_Format)
        return;
    release(c);
    c->ready = false;
    if (!param || spa_format_video_raw_parse(param, &c->info) < 0)
        return;
    bool dma = spa_pod_find_prop(param, NULL, SPA_FORMAT_VIDEO_modifier) != NULL;
    int types = dma ? (1 << SPA_DATA_DmaBuf) : (1 << SPA_DATA_MemFd) | (1 << SPA_DATA_MemPtr);
    uint8_t storage[512];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(storage, sizeof(storage));
    const struct spa_pod *params[] = {
        spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers, SPA_PARAM_BUFFERS_buffers,
                                   SPA_POD_CHOICE_RANGE_Int(4, 2, 16), SPA_PARAM_BUFFERS_dataType, SPA_POD_Int(types)),
        spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta, SPA_PARAM_META_type,
                                   SPA_POD_Id(SPA_META_Header), SPA_PARAM_META_size,
                                   SPA_POD_Int(sizeof(struct spa_meta_header)))};
    c->ready = pw.stream_update_params(c->stream, params, SPA_N_ELEMENTS(params)) >= 0;
}
static void process(void *data) {
    struct capture *c = data;
    struct pw_buffer *buffer;
    while ((buffer = pw.stream_dequeue_buffer(c->stream))) {
        release(c);
        c->latest = buffer;
    }
}
static void removed(void *data, struct pw_buffer *buffer) {
    struct capture *c = data;
    if (c->latest == buffer)
        c->latest = NULL;
}
static const struct pw_stream_events callbacks = {.version = PW_VERSION_STREAM_EVENTS,
                                                  .state_changed = state,
                                                  .param_changed = format,
                                                  .process = process,
                                                  .remove_buffer = removed};

// The backend can disappear without emitting Session.Closed. A stream
// left PAUSED by the session manager must not repeat its last frame forever.
static void source_removed(void *data, uint32_t id) {
    struct capture *c = data;
    if (id == c->source)
        c->ended = true;
}
static const struct pw_registry_events registry_events = {.version = PW_VERSION_REGISTRY_EVENTS,
                                                          .global_remove = source_removed};

struct capture *capture_open(int fd, uint32_t node, uint64_t serial, uint32_t fps, struct graphics *gl, bool va) {
    struct capture *c = connect_core(fd);
    if (!c)
        return NULL;
    c->fps = fps;
    c->source = node;
    c->registry = pw_core_get_registry(c->core, PW_VERSION_REGISTRY, 0);
    if (c->registry)
        pw_registry_add_listener(c->registry, &c->registry_listener, &registry_events, c);
    char target[32];
    snprintf(target, sizeof(target), "%llu", (unsigned long long)serial);
    struct pw_properties *props =
        pw.properties_new(PW_KEY_MEDIA_TYPE, "Video", PW_KEY_MEDIA_CATEGORY, "Capture", PW_KEY_MEDIA_ROLE, "Screen",
                          serial ? "target.object" : NULL, target, NULL);
    c->stream = pw.stream_new(c->core, "Stella screen share", props);
    if (c->stream) {
        pw.stream_add_listener(c->stream, &c->listener, &callbacks, c);
        if (offer(c, gl, va, serial ? PW_ID_ANY : node, true) >= 0)
            return c;
    }
    capture_close(c);
    return NULL;
}
int capture_shm(struct capture *c) {
    release(c);
    return offer(c, NULL, false, 0, false);
}
int capture_next(struct capture *c, int timeout, struct frame *f) {
    release(c);
    int result = pw_loop_iterate(c->loop, timeout);
    if (c->ended || (result < 0 && result != -EINTR))
        return -1;
    if (!c->latest || !c->ready)
        return 0;
    struct spa_buffer *buffer = c->latest->buffer;
    struct spa_meta_header *header = spa_buffer_find_meta_data(buffer, SPA_META_Header, sizeof(*header));
    if (header && (header->flags & SPA_META_HEADER_FLAG_CORRUPTED))
        return 0;
    if (header && header->pts > 0) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        int64_t age = ts.tv_sec * 1000000000LL + ts.tv_nsec - header->pts;
        if (age > 0 && age < 1000000000)
            f->age_ns = age;
    }
    f->width = c->info.size.width;
    f->height = c->info.size.height;
    if (!f->width || !f->height || f->width > 16384 || f->height > 16384 || !buffer->n_datas)
        return 0;
    for (unsigned i = 0; i < SPA_N_ELEMENTS(formats); ++i)
        if (c->info.format == formats[i].spa)
            f->format = formats[i].drm;
    struct spa_data *d = buffer->datas;
    if (!f->format || !d->chunk || (d->chunk->flags & SPA_CHUNK_FLAG_CORRUPTED))
        return 0;
    if (d->type == SPA_DATA_DmaBuf) {
        f->modifier = c->info.modifier;
        while (f->planes < buffer->n_datas && f->planes < 4 && d->type == SPA_DATA_DmaBuf) {
            if (!d->chunk || d->fd < 0 || d->chunk->stride <= 0)
                return 0;
            f->fd[f->planes] = d->fd;
            f->offset[f->planes] = d->chunk->offset;
            f->stride[f->planes++] = d->chunk->stride;
            ++d;
        }
    } else {
        if (!d->data || !d->chunk->size || d->chunk->stride < (int)f->width * 4)
            return 0;
        uint64_t size = (uint64_t)d->chunk->stride * f->height;
        if (size + d->chunk->offset > d->maxsize)
            return 0;
        f->stride[0] = d->chunk->stride;
        f->pixels = (uint8_t *)d->data + d->chunk->offset;
    }
    return 1;
}
