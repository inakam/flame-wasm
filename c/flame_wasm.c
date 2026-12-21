#include <stdlib.h>
#include <emscripten/emscripten.h>
#include "lame.h"

typedef struct {
    lame_t gfp;
    int num_channels;
} FlameEncoder;

EMSCRIPTEN_KEEPALIVE
const char *flame_version(void) {
    return get_lame_version();
}

EMSCRIPTEN_KEEPALIVE
int flame_flush_buffer_size(void) {
    return LAME_FLAME_FLUSH_BUFFER_SIZE;
}

EMSCRIPTEN_KEEPALIVE
FlameEncoder *flame_encoder_create(
    int sample_rate,
    int num_channels,
    int bitrate_kbps,
    int mode,
    int reset_frame
) {
    if (num_channels != 1 && num_channels != 2) {
        return NULL;
    }
    if (reset_frame < 0) {
        return NULL;
    }

    lame_t gfp = lame_init();
    if (!gfp) {
        return NULL;
    }

    lame_set_in_samplerate(gfp, sample_rate);
    lame_set_num_channels(gfp, num_channels);
    lame_set_mode(gfp, (MPEG_mode)mode);
    lame_set_VBR(gfp, vbr_off);
    lame_set_brate(gfp, bitrate_kbps);
    /* ストリーミング先頭に不要な Xing/Info VBR ヘッダや ID3 タグを書かず純粋な CBR フレームにする */
    lame_set_bWriteVbrTag(gfp, 0);
    lame_set_write_id3tag_automatic(gfp, 0);
    if (reset_frame > 0) {
        if (lame_set_flame_option(gfp, "reset_frame", (double)reset_frame) < 0) {
            lame_close(gfp);
            return NULL;
        }
    }

    if (lame_init_params(gfp) < 0) {
        lame_close(gfp);
        return NULL;
    }

    FlameEncoder *enc = (FlameEncoder *)malloc(sizeof(FlameEncoder));
    if (!enc) {
        lame_close(gfp);
        return NULL;
    }
    enc->gfp = gfp;
    enc->num_channels = num_channels;
    return enc;
}

EMSCRIPTEN_KEEPALIVE
int flame_encoder_encode_int16(
    FlameEncoder *enc,
    const short *left,
    const short *right,
    int num_samples,
    unsigned char *out,
    int out_size
) {
    if (!enc || !enc->gfp) {
        return -1;
    }
    const short *pcm_r = enc->num_channels == 1 ? NULL : right;
    return lame_encode_buffer(enc->gfp, left, pcm_r, num_samples, out, out_size);
}

EMSCRIPTEN_KEEPALIVE
int flame_encoder_encode_float(
    FlameEncoder *enc,
    const float *left,
    const float *right,
    int num_samples,
    unsigned char *out,
    int out_size
) {
    if (!enc || !enc->gfp) {
        return -1;
    }
    const float *pcm_r = enc->num_channels == 1 ? NULL : right;
    return lame_encode_buffer_ieee_float(enc->gfp, left, pcm_r, num_samples, out, out_size);
}

EMSCRIPTEN_KEEPALIVE
int flame_encoder_flush(
    FlameEncoder *enc,
    unsigned char *out,
    int out_size
) {
    if (!enc || !enc->gfp) {
        return -1;
    }
    return lame_encode_flush(enc->gfp, out, out_size);
}

EMSCRIPTEN_KEEPALIVE
void flame_encoder_destroy(FlameEncoder *enc) {
    if (!enc) {
        return;
    }
    if (enc->gfp) {
        lame_close(enc->gfp);
        enc->gfp = NULL;
    }
    free(enc);
}
