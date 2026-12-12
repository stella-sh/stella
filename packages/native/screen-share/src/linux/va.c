// VA-API Baseline: one previous reference, no B frames, synchronous output.
// VPP converts/scales PRIME RGB surfaces on the GPU. Memory capture uploads
// the same I420 planes used by the software floor, via a linear NV12 image.
#include "frame.h"
#include <dlfcn.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <va/va.h>
#include <va/va_drm.h>
#include <va/va_drmcommon.h>
#include <va/va_vpp.h>

#define VA_API(X) \
    X(Initialize) X(Terminate) X(QueryVendorString) X(CreateConfig) X(DestroyConfig) X(CreateContext) \
    X(DestroyContext) X(CreateSurfaces) X(DestroySurfaces) X(SyncSurface) X(CreateBuffer) \
    X(DestroyBuffer) X(MapBuffer) X(UnmapBuffer) X(BeginPicture) X(RenderPicture) X(EndPicture) \
    X(CreateImage) X(PutImage) X(DestroyImage)
#define DECLARE(name) __typeof__(&va##name) name;
struct va {
    void *lib, *drm;
    int fd;
    VA_API(DECLARE)
    VADisplay d;
    VAConfigID codec, scaler;
    VAContextID encoder, vpp;
    VASurfaceID surfaces[3]; // input, reconstruction ping-pong
    VABufferID output;
    VAImage image;
    uint32_t w, h, fps, bps, number, idr;
    VAPictureH264 previous;
};

void va_close(struct va *v) {
    if (!v)
        return;
    if (v->d) {
        if (v->image.image_id != VA_INVALID_ID)
            v->DestroyImage(v->d, v->image.image_id);
        if (v->output != VA_INVALID_ID)
            v->DestroyBuffer(v->d, v->output);
        if (v->encoder != VA_INVALID_ID)
            v->DestroyContext(v->d, v->encoder);
        if (v->vpp != VA_INVALID_ID)
            v->DestroyContext(v->d, v->vpp);
        if (v->surfaces[0] != VA_INVALID_ID)
            v->DestroySurfaces(v->d, v->surfaces, 3);
        if (v->codec != VA_INVALID_ID)
            v->DestroyConfig(v->d, v->codec);
        if (v->scaler != VA_INVALID_ID)
            v->DestroyConfig(v->d, v->scaler);
        v->Terminate(v->d);
    }
    if (v->fd >= 0)
        close(v->fd);
    if (v->drm)
        dlclose(v->drm);
    if (v->lib)
        dlclose(v->lib);
    free(v);
}
const char *va_name(struct va *v) {
    const char *name = v->QueryVendorString(v->d);
    return name ? name : "DRM";
}
void va_rate(struct va *v, uint32_t bps) { v->bps = bps; }

bool va_upload(struct va *v, const uint8_t *y, const uint8_t *u, const uint8_t *cr) {
    VAImage *img = &v->image;
    VAImageFormat fmt = {.fourcc = VA_FOURCC_NV12, .byte_order = VA_LSB_FIRST, .bits_per_pixel = 12};
    if (img->image_id == VA_INVALID_ID && v->CreateImage(v->d, &fmt, v->w, v->h, img))
        return false;
    void *base;
    if (img->num_planes < 2 || v->MapBuffer(v->d, img->buf, &base))
        return false;
    for (uint32_t row = 0; row < v->h; ++row) {
        uint8_t *line = (uint8_t *)base + img->offsets[0] + row * img->pitches[0];
        if (y)
            memcpy(line, y + row * v->w, v->w);
        else
            memset(line, 16, v->w);
    }
    for (uint32_t row = 0; row < v->h / 2; ++row) {
        uint8_t *line = (uint8_t *)base + img->offsets[1] + row * img->pitches[1];
        for (uint32_t x = 0; x < v->w / 2; ++x) {
            line[x * 2] = u ? u[row * v->w / 2 + x] : 128;
            line[x * 2 + 1] = cr ? cr[row * v->w / 2 + x] : 128;
        }
    }
    v->UnmapBuffer(v->d, img->buf);
    return !v->PutImage(v->d, v->surfaces[0], img->image_id, 0, 0, v->w, v->h, 0, 0, v->w, v->h);
}
static struct va *open_node(const char *path, uint32_t w, uint32_t h, uint32_t fps, uint32_t bps) {
    struct va *v = calloc(1, sizeof(*v));
    if (!v)
        return NULL;
    v->fd = open(path, O_RDWR | O_CLOEXEC);
    if (v->fd < 0)
        goto fail;
    v->w = w;
    v->h = h;
    v->fps = fps;
    v->bps = bps;
    v->codec = v->scaler = v->encoder = v->vpp = v->output = v->image.image_id = v->surfaces[0] = VA_INVALID_ID;
    v->lib = dlopen("libva.so.2", RTLD_NOW | RTLD_LOCAL);
    v->drm = dlopen("libva-drm.so.2", RTLD_NOW | RTLD_LOCAL);
    if (!v->lib || !v->drm)
        goto fail;
#define LOAD(name) \
    if (!(v->name = dlsym(v->lib, "va" #name))) \
        goto fail;
    VA_API(LOAD)
    __typeof__(&vaGetDisplayDRM) display = dlsym(v->drm, "vaGetDisplayDRM");
    if (!display)
        goto fail;
    VADisplay d = display(v->fd);
    int major, minor;
    if (!d || v->Initialize(d, &major, &minor))
        goto fail;
    v->d = d;
    VAConfigAttrib attrs[] = {{VAConfigAttribRTFormat, VA_RT_FORMAT_YUV420},
                              {VAConfigAttribRateControl, VA_RC_CBR},
                              {VAConfigAttribEncPackedHeaders, VA_ENC_PACKED_HEADER_NONE}};
    if (v->CreateConfig(d, VAProfileH264ConstrainedBaseline, VAEntrypointEncSlice, attrs, 3, &v->codec) &&
        v->CreateConfig(d, VAProfileH264ConstrainedBaseline, VAEntrypointEncSliceLP, attrs, 3, &v->codec))
        goto fail;
    if (v->CreateSurfaces(d, VA_RT_FORMAT_YUV420, (w + 15) & ~15, (h + 15) & ~15, v->surfaces, 3, NULL, 0) ||
        v->CreateContext(d, v->codec, (w + 15) & ~15, (h + 15) & ~15, VA_PROGRESSIVE, v->surfaces, 3, &v->encoder) ||
        v->CreateBuffer(d, v->encoder, VAEncCodedBufferType, 4 * 1024 * 1024, 1, NULL, &v->output) ||
        !va_upload(v, NULL, NULL, NULL))
        goto fail;
    return v;
fail:
    va_close(v);
    return NULL;
}
struct va *va_open(uint32_t w, uint32_t h, uint32_t fps, uint32_t bps) {
    for (int i = 128; i < 192; ++i) {
        char path[64];
        snprintf(path, sizeof(path), "/dev/dri/renderD%d", i);
        if (access(path, R_OK | W_OK))
            continue;
        struct va *v = open_node(path, w, h, fps, bps);
        if (v)
            return v;
    }
    return NULL;
}
static bool render(struct va *v, VAContextID ctx, VABufferType type, void *data, size_t size) {
    VABufferID id;
    if (v->CreateBuffer(v->d, ctx, type, size, 1, data, &id))
        return false;
    VAStatus s = v->RenderPicture(v->d, ctx, &id, 1);
    v->DestroyBuffer(v->d, id);
    return !s;
}
bool va_blit(struct va *v, const struct frame *f, int x, int y, int width, int height) {
    if (f->planes != 1 || !f->stride[0])
        return false;
    if (v->vpp == VA_INVALID_ID &&
        (v->CreateConfig(v->d, VAProfileNone, VAEntrypointVideoProc, NULL, 0, &v->scaler) ||
         v->CreateContext(v->d, v->scaler, v->w, v->h, VA_PROGRESSIVE, v->surfaces, 1, &v->vpp)))
        return false;
    uint32_t fmt;
    switch (f->format) {
    case DRM_FORMAT_XRGB8888:
        fmt = VA_FOURCC_BGRX;
        break;
    case DRM_FORMAT_ARGB8888:
        fmt = VA_FOURCC_BGRA;
        break;
    case DRM_FORMAT_XBGR8888:
        fmt = VA_FOURCC_RGBX;
        break;
    case DRM_FORMAT_ABGR8888:
        fmt = VA_FOURCC_RGBA;
        break;
    default:
        return false;
    }
    VADRMPRIMESurfaceDescriptor prime = {
        .fourcc = fmt,
        .width = f->width,
        .height = f->height,
        .num_objects = 1,
        .objects = {{.fd = f->fd[0],
                     .size = f->offset[0] + f->stride[0] * f->height,
                     .drm_format_modifier = f->modifier}},
        .num_layers = 1,
        .layers = {{.drm_format = f->format, .num_planes = 1, .pitch = {f->stride[0]}, .offset = {f->offset[0]}}}};
    VASurfaceAttrib attrs[] = {{VASurfaceAttribMemoryType,
                                VA_SURFACE_ATTRIB_SETTABLE,
                                {.type = VAGenericValueTypeInteger, .value.i = VA_SURFACE_ATTRIB_MEM_TYPE_DRM_PRIME_2}},
                               {VASurfaceAttribExternalBufferDescriptor,
                                VA_SURFACE_ATTRIB_SETTABLE,
                                {.type = VAGenericValueTypePointer, .value.p = &prime}}};
    VASurfaceID source;
    if (v->CreateSurfaces(v->d, VA_RT_FORMAT_RGB32, f->width, f->height, &source, 1, attrs, 2))
        return false;
    VARectangle rect = {x, y, width, height};
    VAProcPipelineParameterBuffer pipe = {.surface = source,
                                          .output_region = &rect,
                                          .output_background_color = 0xff000000,
                                          .output_color_standard = VAProcColorStandardBT709};
    bool ok = !v->BeginPicture(v->d, v->vpp, v->surfaces[0]);
    if (ok) {
        ok = render(v, v->vpp, VAProcPipelineParameterBufferType, &pipe, sizeof(pipe));
        ok = !v->EndPicture(v->d, v->vpp) && ok && !v->SyncSurface(v->d, v->surfaces[0]);
    }
    v->DestroySurfaces(v->d, &source, 1);
    return ok;
}

int va_encode(struct va *v, bool key, uint8_t *bytes, uint32_t capacity) {
    uint32_t gop = 4 * v->fps;
    key = key || v->number >= gop || !v->number;
    if (key) {
        v->number = 0;
        v->idr ^= 1;
    }
    uint32_t n = v->number, mbw = (v->w + 15) / 16, mbh = (v->h + 15) / 16;
    VAEncSequenceParameterBufferH264 seq = {.level_idc = 40,
                                            .intra_period = gop,
                                            .intra_idr_period = gop,
                                            .ip_period = 1,
                                            .bits_per_second = v->bps,
                                            .max_num_ref_frames = 1,
                                            .picture_width_in_mbs = mbw,
                                            .picture_height_in_mbs = mbh,
                                            .frame_crop_right_offset = (mbw * 16 - v->w) / 2,
                                            .frame_crop_bottom_offset = (mbh * 16 - v->h) / 2,
                                            .vui_parameters_present_flag = 1,
                                            .num_units_in_tick = 1,
                                            .time_scale = v->fps * 2};
    seq.frame_cropping_flag = seq.frame_crop_right_offset || seq.frame_crop_bottom_offset;
    seq.seq_fields.bits.chroma_format_idc = 1;
    seq.seq_fields.bits.frame_mbs_only_flag = 1;
    seq.seq_fields.bits.direct_8x8_inference_flag = 1;
    seq.seq_fields.bits.log2_max_frame_num_minus4 = 4;
    seq.seq_fields.bits.log2_max_pic_order_cnt_lsb_minus4 = 4;
    seq.vui_fields.bits.timing_info_present_flag = 1;
    VAEncPictureParameterBufferH264 pic = {.CurrPic = {.picture_id = v->surfaces[1 + (n & 1)],
                                                       .frame_idx = n,
                                                       .flags = VA_PICTURE_H264_SHORT_TERM_REFERENCE,
                                                       .TopFieldOrderCnt = 2 * n,
                                                       .BottomFieldOrderCnt = 2 * n},
                                           .coded_buf = v->output,
                                           .frame_num = n,
                                           .pic_init_qp = 26};
    pic.pic_fields.bits.idr_pic_flag = key;
    pic.pic_fields.bits.reference_pic_flag = 1;
    pic.pic_fields.bits.deblocking_filter_control_present_flag = 1;
    VAEncSliceParameterBufferH264 slice = {.num_macroblocks = mbw * mbh,
                                           .macroblock_info = VA_INVALID_ID,
                                           .slice_type = key ? 2 : 0,
                                           .idr_pic_id = v->idr,
                                           .pic_order_cnt_lsb = 2 * n};
    const VAPictureH264 invalid = {.picture_id = VA_INVALID_ID, .flags = VA_PICTURE_H264_INVALID};
    for (int i = 0; i < 16; ++i)
        pic.ReferenceFrames[i] = invalid;
    for (int i = 0; i < 32; ++i)
        slice.RefPicList0[i] = slice.RefPicList1[i] = invalid;
    if (!key)
        pic.ReferenceFrames[0] = slice.RefPicList0[0] = v->previous;
    struct {
        VAEncMiscParameterType type;
        VAEncMiscParameterRateControl data;
    } rc = {VAEncMiscParameterTypeRateControl,
            {.bits_per_second = v->bps, .target_percentage = 100, .window_size = 500, .initial_qp = 26}};
    struct {
        VAEncMiscParameterType type;
        VAEncMiscParameterFrameRate data;
    } fps = {VAEncMiscParameterTypeFrameRate, {.framerate = v->fps}};
    if (v->BeginPicture(v->d, v->encoder, v->surfaces[0]))
        return -1;
#define SEND(type, buf) render(v, v->encoder, type, &buf, sizeof(buf))
    bool ok = (!key || SEND(VAEncSequenceParameterBufferType, seq)) && SEND(VAEncMiscParameterBufferType, rc) &&
              SEND(VAEncMiscParameterBufferType, fps) && SEND(VAEncPictureParameterBufferType, pic) &&
              SEND(VAEncSliceParameterBufferType, slice);
    if (v->EndPicture(v->d, v->encoder) || !ok || v->SyncSurface(v->d, v->surfaces[0]))
        return -1;
    void *map;
    if (v->MapBuffer(v->d, v->output, &map))
        return -1;
    uint32_t len = 0;
    for (VACodedBufferSegment *seg = map; seg; seg = seg->next) {
        if (seg->size > capacity - len || (seg->status & VA_CODED_BUF_STATUS_SLICE_OVERFLOW_MASK)) {
            ok = false;
            break;
        }
        memcpy(bytes + len, seg->buf, seg->size);
        len += seg->size;
    }
    v->UnmapBuffer(v->d, v->output);
    v->previous = pic.CurrPic;
    v->number++;
    return ok ? (int)len : -1;
}
