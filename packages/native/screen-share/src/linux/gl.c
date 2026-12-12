#define EGL_EGLEXT_PROTOTYPES
#include <stdbool.h>
// EGL imports the compositor's DMA-BUF directly. Blit into one retained RGBA
// texture: the compositor gets its buffer back even for a static window, while
// NVENC can keep encoding repeats and answer a PLI without a new capture.
#include "frame.h"
#include <dlfcn.h>
#include <stdlib.h>
#include <string.h>
#include <EGL/egl.h>
#include <EGL/eglext.h>
#define GL_GLEXT_PROTOTYPES
#include <GL/gl.h>
#include <GL/glext.h>

#define API(X) \
    X(eglQueryDevicesEXT) X(eglGetPlatformDisplayEXT) X(eglInitialize) X(eglTerminate) \
    X(eglQueryString) X(eglBindAPI) X(eglCreateContext) X(eglMakeCurrent) X(eglDestroyContext) \
    X(eglCreateImageKHR) X(eglDestroyImageKHR) X(eglQueryDmaBufModifiersEXT) X(glGenTextures) \
    X(glBindTexture) X(glTexImage2D) X(glPixelStorei) X(glGenFramebuffers) X(glBindFramebuffer) \
    X(glFramebufferTexture2D) X(glCheckFramebufferStatus) X(glBlitFramebuffer) X(glClear) X(glFinish) \
    X(glGetError) X(glGetString)
#define DECLARE(name) __typeof__(&name) name;
struct graphics {
    void *lib;
    API(DECLARE)
    void (*image_target)(GLenum, void *);
    EGLDisplay display;
    EGLContext context;
    GLuint input, output, read, draw;
    int width, height;
};
void gl_close(struct graphics *g) {
    if (!g)
        return;
    if (g->display) {
        g->eglMakeCurrent(g->display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (g->context)
            g->eglDestroyContext(g->display, g->context);
        g->eglTerminate(g->display);
    }
    if (g->lib)
        dlclose(g->lib);
    free(g);
}
struct graphics *gl_open(void) {
    struct graphics *g = calloc(1, sizeof(*g));
    if (!g)
        return NULL;
    g->lib = dlopen("libEGL.so.1", RTLD_NOW | RTLD_LOCAL);
    if (!g->lib)
        goto fail;
    PFNEGLGETPROCADDRESSPROC get = dlsym(g->lib, "eglGetProcAddress");
    if (!get)
        goto fail;
#define LOAD(name) \
    if (!(g->name = (void *)get(#name))) \
        goto fail;
    API(LOAD)
    g->image_target = (void *)get("glEGLImageTargetTexture2DOES");
    EGLDeviceEXT devices[16];
    EGLint n;
    if (!g->eglQueryDevicesEXT(16, devices, &n))
        goto fail;
    for (int i = 0; i < n; ++i) {
        EGLDisplay d = g->eglGetPlatformDisplayEXT(EGL_PLATFORM_DEVICE_EXT, devices[i], NULL);
        if (!d || !g->eglInitialize(d, NULL, NULL))
            continue;
        const char *vendor = g->eglQueryString(d, EGL_VENDOR);
        if (vendor && strstr(vendor, "NVIDIA")) {
            g->display = d;
            break;
        }
        g->eglTerminate(d);
    }
    if (!g->display || !g->eglBindAPI(EGL_OPENGL_API))
        goto fail;
    g->context = g->eglCreateContext(g->display, EGL_NO_CONFIG_KHR, EGL_NO_CONTEXT, NULL);
    if (!g->context || !g->eglMakeCurrent(g->display, EGL_NO_SURFACE, EGL_NO_SURFACE, g->context))
        goto fail;
    g->glGenTextures(1, &g->input);
    g->glGenTextures(1, &g->output);
    g->glGenFramebuffers(1, &g->read);
    g->glGenFramebuffers(1, &g->draw);
    if (g->glGetError())
        goto fail;
    return g;
fail:
    gl_close(g);
    return NULL;
}
const char *gl_name(struct graphics *g) {
    const char *name = (const char *)g->glGetString(GL_RENDERER);
    return name ? name : "NVIDIA";
}
int gl_modifiers(struct graphics *g, uint32_t format, uint64_t *mods, int cap) {
    EGLBoolean external[64];
    EGLuint64KHR found[64];
    EGLint n = 0;
    if (!g->image_target || !g->eglQueryDmaBufModifiersEXT(g->display, format, 64, found, external, &n))
        return 0;
    int out = 0;
    for (int i = 0; i < n && i < 64 && out < cap - 1; ++i)
        if (!external[i])
            mods[out++] = found[i];
    if (out)
        mods[out++] = DRM_FORMAT_MOD_INVALID;
    return out;
}
static bool attach(struct graphics *g, GLenum target, GLuint fbo, GLuint texture) {
    g->glBindFramebuffer(target, fbo);
    g->glFramebufferTexture2D(target, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texture, 0);
    return g->glCheckFramebufferStatus(target) == GL_FRAMEBUFFER_COMPLETE;
}
GLuint gl_output(struct graphics *g, int width, int height) {
    g->width = width;
    g->height = height;
    g->glBindTexture(GL_TEXTURE_2D, g->output);
    g->glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    if (!attach(g, GL_DRAW_FRAMEBUFFER, g->draw, g->output))
        return 0;
    g->glClear(GL_COLOR_BUFFER_BIT);
    return g->glGetError() ? 0 : g->output;
}
static bool import(struct graphics *g, const struct frame *f) {
    const EGLint attrs[][5] = {
#define PLANE(n) \
    {EGL_DMA_BUF_PLANE##n##_FD_EXT, EGL_DMA_BUF_PLANE##n##_OFFSET_EXT, EGL_DMA_BUF_PLANE##n##_PITCH_EXT, \
     EGL_DMA_BUF_PLANE##n##_MODIFIER_LO_EXT, EGL_DMA_BUF_PLANE##n##_MODIFIER_HI_EXT}
        PLANE(0), PLANE(1), PLANE(2), PLANE(3)};
    EGLint a[48] = {EGL_WIDTH, f->width, EGL_HEIGHT, f->height, EGL_LINUX_DRM_FOURCC_EXT, f->format};
    int n = 6;
    for (unsigned i = 0; i < f->planes; i++) {
        a[n++] = attrs[i][0];
        a[n++] = f->fd[i];
        a[n++] = attrs[i][1];
        a[n++] = f->offset[i];
        a[n++] = attrs[i][2];
        a[n++] = f->stride[i];
        if (f->modifier != DRM_FORMAT_MOD_INVALID) {
            a[n++] = attrs[i][3];
            a[n++] = f->modifier;
            a[n++] = attrs[i][4];
            a[n++] = f->modifier >> 32;
        }
    }
    a[n] = EGL_NONE;
    EGLImageKHR image = g->eglCreateImageKHR(g->display, EGL_NO_CONTEXT, EGL_LINUX_DMA_BUF_EXT, NULL, a);
    if (!image)
        return false;
    g->image_target(GL_TEXTURE_2D, image);
    g->eglDestroyImageKHR(g->display, image);
    return !g->glGetError();
}
bool gl_blit(struct graphics *g, const struct frame *f, int x, int y, int width, int height) {
    g->glBindTexture(GL_TEXTURE_2D, g->input);
    if (!f->pixels) {
        if (!import(g, f))
            return false;
    } else {
        bool rgb = f->format == DRM_FORMAT_XBGR8888 || f->format == DRM_FORMAT_ABGR8888 ||
                   f->format == DRM_FORMAT_XBGR2101010 || f->format == DRM_FORMAT_ABGR2101010;
        bool ten = f->format == DRM_FORMAT_XBGR2101010 || f->format == DRM_FORMAT_ABGR2101010 ||
                   f->format == DRM_FORMAT_XRGB2101010 || f->format == DRM_FORMAT_ARGB2101010;
        g->glPixelStorei(GL_UNPACK_ROW_LENGTH, f->stride[0] / 4);
        g->glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, f->width, f->height, 0, rgb ? GL_RGBA : GL_BGRA,
                        ten ? GL_UNSIGNED_INT_2_10_10_10_REV : GL_UNSIGNED_BYTE, f->pixels);
    }
    if (!attach(g, GL_READ_FRAMEBUFFER, g->read, g->input))
        return false;
    if (width != g->width || height != g->height)
        g->glClear(GL_COLOR_BUFFER_BIT);
    g->glBlitFramebuffer(0, 0, f->width, f->height, x, y, x + width, y + height, GL_COLOR_BUFFER_BIT, GL_LINEAR);
    // Complete the read before PipeWire can reuse the input.
    g->glFinish();
    return !g->glGetError();
}
