// A synchronous, no-lookahead NVENC session on the same EGL context as gl.c.
// The registered input outlives the session, but is mapped only for encode.
#include <dlfcn.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <ffnvcodec/nvEncodeAPI.h>

struct nv {
    void *lib, *session;
    NV_ENCODE_API_FUNCTION_LIST api;
    NV_ENC_INITIALIZE_PARAMS init;
    NV_ENC_CONFIG config;
    NV_ENC_REGISTERED_PTR input;
    NV_ENC_OUTPUT_PTR output;
};

void nv_close(struct nv *n) {
    if (!n)
        return;
    if (n->session) {
        if (n->output)
            n->api.nvEncDestroyBitstreamBuffer(n->session, n->output);
        if (n->input)
            n->api.nvEncUnregisterResource(n->session, n->input);
        n->api.nvEncDestroyEncoder(n->session);
    }
    if (n->lib)
        dlclose(n->lib);
    free(n);
}
static void set_rate(struct nv *n, uint32_t bps) {
    NV_ENC_RC_PARAMS *rc = &n->config.rcParams;
    rc->rateControlMode = NV_ENC_PARAMS_RC_VBR;
    rc->averageBitRate = bps;
    rc->maxBitRate = bps;
    rc->vbvBufferSize = 3 * bps / n->init.frameRateNum;
    rc->vbvInitialDelay = rc->vbvBufferSize;
    rc->enableLookahead = 0;
    rc->zeroReorderDelay = 1;
}
int nv_rate(struct nv *n, uint32_t bps) {
    set_rate(n, bps);
    NV_ENC_RECONFIGURE_PARAMS params = {.version = NV_ENC_RECONFIGURE_PARAMS_VER, .reInitEncodeParams = n->init};
    return n->api.nvEncReconfigureEncoder(n->session, &params);
}
struct nv *nv_open(uint32_t texture, uint32_t w, uint32_t h, uint32_t fps, uint32_t bps, int *status) {
    struct nv *n = calloc(1, sizeof(*n));
    if (!n)
        return NULL;
    n->lib = dlopen("libnvidia-encode.so.1", RTLD_NOW | RTLD_LOCAL);
    if (!n->lib || !texture)
        goto fail;
    __typeof__(&NvEncodeAPICreateInstance) create = dlsym(n->lib, "NvEncodeAPICreateInstance");
    if (!create)
        goto fail;
    n->api.version = NV_ENCODE_API_FUNCTION_LIST_VER;
#define CHECK(call) \
    if ((*status = (call)) != NV_ENC_SUCCESS) \
    goto fail
    CHECK(create(&n->api));
    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open = {.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER,
                                                 .apiVersion = NVENCAPI_VERSION,
                                                 .deviceType = NV_ENC_DEVICE_TYPE_OPENGL};
    CHECK(n->api.nvEncOpenEncodeSessionEx(&open, &n->session));
    n->init = (NV_ENC_INITIALIZE_PARAMS){.version = NV_ENC_INITIALIZE_PARAMS_VER,
                                         .encodeGUID = NV_ENC_CODEC_H264_GUID,
                                         .presetGUID = NV_ENC_PRESET_P4_GUID,
                                         .tuningInfo = NV_ENC_TUNING_INFO_LOW_LATENCY,
                                         .encodeWidth = w,
                                         .encodeHeight = h,
                                         .darWidth = w,
                                         .darHeight = h,
                                         .frameRateNum = fps,
                                         .frameRateDen = 1,
                                         .enablePTD = 1,
                                         .encodeConfig = &n->config};
    NV_ENC_PRESET_CONFIG preset = {.version = NV_ENC_PRESET_CONFIG_VER, .presetCfg.version = NV_ENC_CONFIG_VER};
    CHECK(n->api.nvEncGetEncodePresetConfigEx(n->session, n->init.encodeGUID, n->init.presetGUID, n->init.tuningInfo,
                                              &preset));
    n->config = preset.presetCfg;
    n->config.profileGUID = NV_ENC_H264_PROFILE_BASELINE_GUID;
    n->config.gopLength = fps * 4;
    n->config.frameIntervalP = 1;
    NV_ENC_CONFIG_H264 *h264 = &n->config.encodeCodecConfig.h264Config;
    h264->idrPeriod = n->config.gopLength;
    h264->level = NV_ENC_LEVEL_H264_4;
    h264->entropyCodingMode = NV_ENC_H264_ENTROPY_CODING_MODE_CAVLC;
    h264->repeatSPSPPS = 1;
    h264->chromaFormatIDC = 1;
    set_rate(n, bps);
    CHECK(n->api.nvEncInitializeEncoder(n->session, &n->init));
    NV_ENC_INPUT_RESOURCE_OPENGL_TEX tex = {.texture = texture, .target = 0x0DE1 /* GL_TEXTURE_2D */};
    NV_ENC_REGISTER_RESOURCE reg = {.version = NV_ENC_REGISTER_RESOURCE_VER,
                                    .resourceType = NV_ENC_INPUT_RESOURCE_TYPE_OPENGL_TEX,
                                    .width = w,
                                    .height = h,
                                    .pitch = w * 4,
                                    .resourceToRegister = &tex,
                                    .bufferFormat = NV_ENC_BUFFER_FORMAT_ABGR,
                                    .bufferUsage = NV_ENC_INPUT_IMAGE};
    CHECK(n->api.nvEncRegisterResource(n->session, &reg));
    n->input = reg.registeredResource;
    NV_ENC_CREATE_BITSTREAM_BUFFER buffer = {.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER};
    CHECK(n->api.nvEncCreateBitstreamBuffer(n->session, &buffer));
    n->output = buffer.bitstreamBuffer;
    return n;
fail:
    nv_close(n);
    return NULL;
}
int nv_encode(struct nv *n, bool key, uint8_t *bytes, uint32_t capacity) {
    NV_ENC_MAP_INPUT_RESOURCE map = {.version = NV_ENC_MAP_INPUT_RESOURCE_VER, .registeredResource = n->input};
    int status = n->api.nvEncMapInputResource(n->session, &map);
    if (status)
        return -status;
    NV_ENC_PIC_PARAMS pic = {.version = NV_ENC_PIC_PARAMS_VER,
                             .inputBuffer = map.mappedResource,
                             .bufferFmt = map.mappedBufferFmt,
                             .inputWidth = n->init.encodeWidth,
                             .inputHeight = n->init.encodeHeight,
                             .pictureStruct = NV_ENC_PIC_STRUCT_FRAME,
                             .outputBitstream = n->output,
                             .encodePicFlags = key ? NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS : 0};
    int size = 0;
    status = n->api.nvEncEncodePicture(n->session, &pic);
    if (!status) {
        NV_ENC_LOCK_BITSTREAM lock = {.version = NV_ENC_LOCK_BITSTREAM_VER, .outputBitstream = n->output};
        status = n->api.nvEncLockBitstream(n->session, &lock);
        if (!status) {
            if (lock.bitstreamSizeInBytes <= capacity) {
                size = lock.bitstreamSizeInBytes;
                memcpy(bytes, lock.bitstreamBufferPtr, size);
            }
            n->api.nvEncUnlockBitstream(n->session, n->output);
        }
    }
    n->api.nvEncUnmapInputResource(n->session, map.mappedResource);
    return status ? -status : size;
}
