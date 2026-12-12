#pragma once
#include <stdint.h>
#include <drm_fourcc.h>

// Owned by PipeWire until the next capture_next. A null pixels pointer
// indicates a DMA-BUF; otherwise stride is in bytes, pixels are packed RGBX.
struct frame {
    const uint8_t *pixels;
    uint64_t modifier, age_ns;
    uint32_t width, height, format, planes;
    int fd[4];
    uint32_t offset[4], stride[4];
};

struct graphics;
int gl_modifiers(struct graphics *, uint32_t format, uint64_t *mods, int cap);