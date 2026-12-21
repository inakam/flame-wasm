#ifndef FLAME_WASM_NEON_SHIM_H
#define FLAME_WASM_NEON_SHIM_H

#ifdef __wasm_simd128__
#include <stdint.h>
#include <string.h>
#include <wasm_simd128.h>

#define WNS static inline __attribute__((always_inline, unused))

typedef float float32x4_t __attribute__((vector_size(16)));
typedef double float64x2_t __attribute__((vector_size(16)));
typedef int32_t int32x4_t __attribute__((vector_size(16)));
typedef uint32_t uint32x4_t __attribute__((vector_size(16)));
typedef uint8_t uint8x16_t __attribute__((vector_size(16)));
typedef float float32x2_t __attribute__((vector_size(8)));

typedef struct { float32x4_t val[2]; } float32x4x2_t;
typedef struct { v128_t val[4]; } uint8x16x4_t;

WNS float32x4_t vld1q_f32(const float *p) { return (float32x4_t) wasm_v128_load(p); }
WNS int32x4_t vld1q_s32(const int32_t *p) { return (int32x4_t) wasm_v128_load(p); }
WNS uint32x4_t vld1q_u32(const uint32_t *p) { return (uint32x4_t) wasm_v128_load(p); }
WNS uint8x16_t vld1q_u8(const uint8_t *p) { return (uint8x16_t) wasm_v128_load(p); }
WNS float32x2_t vld1_f32(const float *p) { float32x2_t v; memcpy(&v, p, sizeof(v)); return v; }

WNS uint8x16x4_t vld1q_u8_x4(const uint8_t *p)
{
    uint8x16x4_t t;
    t.val[0] = wasm_v128_load(p);
    t.val[1] = wasm_v128_load(p + 16);
    t.val[2] = wasm_v128_load(p + 32);
    t.val[3] = wasm_v128_load(p + 48);
    return t;
}

WNS void vst1q_f32(float *p, float32x4_t v) { wasm_v128_store(p, (v128_t) v); }
WNS void vst1q_u32(uint32_t *p, uint32x4_t v) { wasm_v128_store(p, (v128_t) v); }
WNS void vst2q_f32(float *p, float32x4x2_t v)
{
    v128_t const a = (v128_t) v.val[0];
    v128_t const b = (v128_t) v.val[1];
    wasm_v128_store(p, wasm_i32x4_shuffle(a, b, 0, 4, 1, 5));
    wasm_v128_store(p + 4, wasm_i32x4_shuffle(a, b, 2, 6, 3, 7));
}

WNS float32x4_t vdupq_n_f32(float x) { return (float32x4_t) wasm_f32x4_splat(x); }
WNS int32x4_t vdupq_n_s32(int32_t x) { return (int32x4_t) wasm_i32x4_splat(x); }

WNS float32x4_t vaddq_f32(float32x4_t a, float32x4_t b) { return (float32x4_t) wasm_f32x4_add((v128_t) a, (v128_t) b); }
WNS float32x4_t vsubq_f32(float32x4_t a, float32x4_t b) { return (float32x4_t) wasm_f32x4_sub((v128_t) a, (v128_t) b); }
WNS float32x4_t vmulq_f32(float32x4_t a, float32x4_t b) { return (float32x4_t) wasm_f32x4_mul((v128_t) a, (v128_t) b); }
WNS float32x4_t vmulq_n_f32(float32x4_t a, float b) { return (float32x4_t) wasm_f32x4_mul((v128_t) a, wasm_f32x4_splat(b)); }
WNS float32x4_t vfmaq_f32(float32x4_t a, float32x4_t b, float32x4_t c) { return vaddq_f32(a, vmulq_f32(b, c)); }
WNS float32x4_t vfmaq_n_f32(float32x4_t a, float32x4_t b, float c) { return vaddq_f32(a, vmulq_n_f32(b, c)); }
WNS float32x4_t vfmsq_f32(float32x4_t a, float32x4_t b, float32x4_t c) { return vsubq_f32(a, vmulq_f32(b, c)); }
WNS float32x4_t vfmsq_n_f32(float32x4_t a, float32x4_t b, float c) { return vsubq_f32(a, vmulq_n_f32(b, c)); }

WNS float32x2_t vadd_f32(float32x2_t a, float32x2_t b) { return a + b; }
WNS float32x2_t vsub_f32(float32x2_t a, float32x2_t b) { return a - b; }
WNS float32x2_t vmul_f32(float32x2_t a, float32x2_t b) { return a * b; }
WNS float32x2_t vzip1_f32(float32x2_t a, float32x2_t b) { return __builtin_shufflevector(a, b, 0, 2); }
WNS float32x2_t vzip2_f32(float32x2_t a, float32x2_t b) { return __builtin_shufflevector(a, b, 1, 3); }
WNS float32x4_t vcombine_f32(float32x2_t a, float32x2_t b) { return __builtin_shufflevector(a, b, 0, 1, 2, 3); }

WNS int32x4_t vaddq_s32(int32x4_t a, int32x4_t b) { return (int32x4_t) wasm_i32x4_add((v128_t) a, (v128_t) b); }
WNS int32x4_t vsubq_s32(int32x4_t a, int32x4_t b) { return (int32x4_t) wasm_i32x4_sub((v128_t) a, (v128_t) b); }
WNS uint32x4_t vaddq_u32(uint32x4_t a, uint32x4_t b) { return (uint32x4_t) wasm_i32x4_add((v128_t) a, (v128_t) b); }
WNS uint8x16_t vorrq_u8(uint8x16_t a, uint8x16_t b) { return (uint8x16_t) wasm_v128_or((v128_t) a, (v128_t) b); }

#define vshlq_n_u32(a, n) ((uint32x4_t) wasm_i32x4_shl((v128_t) (a), (n)))

WNS uint32x4_t vcgeq_f32(float32x4_t a, float32x4_t b) { return (uint32x4_t) wasm_f32x4_ge((v128_t) a, (v128_t) b); }
WNS uint32x4_t vcleq_f32(float32x4_t a, float32x4_t b) { return (uint32x4_t) wasm_f32x4_le((v128_t) a, (v128_t) b); }
WNS uint32x4_t vcltq_f32(float32x4_t a, float32x4_t b) { return (uint32x4_t) wasm_f32x4_lt((v128_t) a, (v128_t) b); }
WNS uint32x4_t vcleq_s32(int32x4_t a, int32x4_t b) { return (uint32x4_t) wasm_i32x4_le((v128_t) a, (v128_t) b); }

WNS float32x4_t vbslq_f32(uint32x4_t m, float32x4_t a, float32x4_t b) { return (float32x4_t) wasm_v128_bitselect((v128_t) a, (v128_t) b, (v128_t) m); }
WNS float32x4_t vminq_f32(float32x4_t a, float32x4_t b) { return (float32x4_t) wasm_f32x4_pmin((v128_t) b, (v128_t) a); }
WNS float32x4_t vmaxq_f32(float32x4_t a, float32x4_t b) { return (float32x4_t) wasm_f32x4_pmax((v128_t) b, (v128_t) a); }
WNS float32x4_t vabsq_f32(float32x4_t a) { return (float32x4_t) wasm_f32x4_abs((v128_t) a); }
WNS float32x4_t vsqrtq_f32(float32x4_t a) { return (float32x4_t) wasm_f32x4_sqrt((v128_t) a); }

WNS float32x4_t vrev64q_f32(float32x4_t a) { return (float32x4_t) wasm_i32x4_shuffle((v128_t) a, (v128_t) a, 1, 0, 3, 2); }
#define vextq_f32(a, b, n) __builtin_shufflevector((a), (b), (n), (n) + 1, (n) + 2, (n) + 3)
#define vgetq_lane_f32(v, lane) ((v)[lane])

WNS float32x4_t vtrn1q_f32(float32x4_t a, float32x4_t b) { return (float32x4_t) wasm_i32x4_shuffle((v128_t) a, (v128_t) b, 0, 4, 2, 6); }
WNS float32x4_t vtrn2q_f32(float32x4_t a, float32x4_t b) { return (float32x4_t) wasm_i32x4_shuffle((v128_t) a, (v128_t) b, 1, 5, 3, 7); }
WNS float64x2_t vtrn1q_f64(float64x2_t a, float64x2_t b) { return (float64x2_t) wasm_i64x2_shuffle((v128_t) a, (v128_t) b, 0, 2); }
WNS float64x2_t vtrn2q_f64(float64x2_t a, float64x2_t b) { return (float64x2_t) wasm_i64x2_shuffle((v128_t) a, (v128_t) b, 1, 3); }

WNS float32x4_t vreinterpretq_f32_f64(float64x2_t a) { return (float32x4_t) a; }
WNS float64x2_t vreinterpretq_f64_f32(float32x4_t a) { return (float64x2_t) a; }
WNS float32x4_t vreinterpretq_f32_u8(uint8x16_t a) { return (float32x4_t) a; }
WNS int32x4_t vreinterpretq_s32_u32(uint32x4_t a) { return (int32x4_t) a; }
WNS uint32x4_t vreinterpretq_u32_s32(int32x4_t a) { return (uint32x4_t) a; }
WNS uint8x16_t vreinterpretq_u8_u32(uint32x4_t a) { return (uint8x16_t) a; }

WNS uint8x16_t vqtbl1q_u8(uint8x16_t t, uint8x16_t idx)
{
    return (uint8x16_t) wasm_i8x16_swizzle((v128_t) t, (v128_t) idx);
}

WNS uint8x16_t vqtbl4q_u8(uint8x16x4_t t, uint8x16_t idx)
{
    v128_t const i = (v128_t) idx;
    v128_t const r0 = wasm_i8x16_swizzle(t.val[0], i);
    v128_t const r1 = wasm_i8x16_swizzle(t.val[1], wasm_i8x16_sub(i, wasm_i8x16_splat(16)));
    v128_t const r2 = wasm_i8x16_swizzle(t.val[2], wasm_i8x16_sub(i, wasm_i8x16_splat(32)));
    v128_t const r3 = wasm_i8x16_swizzle(t.val[3], wasm_i8x16_sub(i, wasm_i8x16_splat(48)));
    return (uint8x16_t) wasm_v128_or(wasm_v128_or(r0, r1), wasm_v128_or(r2, r3));
}

WNS float vaddvq_f32(float32x4_t a)
{
    v128_t const v = (v128_t) a;
    v128_t const s1 = wasm_f32x4_add(v, wasm_i32x4_shuffle(v, v, 2, 3, 0, 1));
    v128_t const s2 = wasm_f32x4_add(s1, wasm_i32x4_shuffle(s1, s1, 1, 0, 3, 2));
    return wasm_f32x4_extract_lane(s2, 0);
}

WNS int32_t vaddvq_s32(int32x4_t a)
{
    v128_t const v = (v128_t) a;
    v128_t const s1 = wasm_i32x4_add(v, wasm_i32x4_shuffle(v, v, 2, 3, 0, 1));
    v128_t const s2 = wasm_i32x4_add(s1, wasm_i32x4_shuffle(s1, s1, 1, 0, 3, 2));
    return wasm_i32x4_extract_lane(s2, 0);
}

WNS float vmaxvq_f32(float32x4_t a)
{
    v128_t const v = (v128_t) a;
    v128_t const m1 = wasm_f32x4_pmax(wasm_i32x4_shuffle(v, v, 2, 3, 0, 1), v);
    v128_t const m2 = wasm_f32x4_pmax(wasm_i32x4_shuffle(m1, m1, 1, 0, 3, 2), m1);
    return wasm_f32x4_extract_lane(m2, 0);
}

#undef WNS
#endif /* __wasm_simd128__ */
#endif /* FLAME_WASM_NEON_SHIM_H */
