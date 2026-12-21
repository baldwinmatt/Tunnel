# Golden vectors

The contract between the Rust codec (`tunnel-proto`) and the TypeScript codec (`lambdas/codec`). Both test suites read these files and must decode every vector to the stated fields and, unless marked `decode_only`, re-encode it to the stated bytes. Wire format: `docs/spec.md` section 4. Head encoding: text-key CBOR maps, as decided in the build decisions.

## `vectors/frames.json`

Array of objects:

| Field                          | Meaning                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                         | Unique.                                                                                                                                                                   |
| `type`                         | Frame type byte as an integer. Unknown values are deliberate vectors.                                                                                                     |
| `direction`                    | `to_cli` (flag bit 0 = 0) or `to_bridge` (bit 0 = 1).                                                                                                                     |
| `stream_id_hex`                | 8 bytes.                                                                                                                                                                  |
| `seq`                          | u32.                                                                                                                                                                      |
| `payload_hex`, `bytes_hex`     | Payload and the whole frame (14-byte header + payload), lowercase hex.                                                                                                    |
| `payload_repeat`, `header_hex` | Replace the two fields above for large payloads: payload is `byte_hex` repeated `count` times, and `header_hex` is the 14 header bytes.                                   |
| `decode_only`                  | Optional. Bytes carry reserved flag bits, so re-encoding writes them as 0 and will not match.                                                                             |
| `expect_error`                 | Optional, currently only `"too_large"`. Decoding the frame must fail with that error; the entry has no expected fields beyond the bytes. Always a `payload_repeat` entry. |

The payload cap is 102400 bytes (100 KiB). `data_payload_exactly_102400_bytes` must decode and re-encode; `data_payload_102401_bytes_rejected` must be rejected with `too_large`. A receiver applies the direction and unknown-type drops from the header alone, before this length check.

## `vectors/heads.json`

Array of `{name, kind, value, cbor_hex}` with `kind` one of `request`, `response`, `error`, and optional `decode_only`.

- Request `{method, path, query?, headers}`; response `{status, headers}`; error `{code, message?}`. `headers` is an ordered array of `[name, value]` text pairs, duplicates kept in order. `path` excludes the query. `query` is omitted when absent and kept when empty.
- Encoders write keys in the order listed above, integers in shortest form, and definite lengths only. Decoders accept any key order, any valid integer width, and ignore unknown keys.
- `decode_only` vectors are not canonical (extra keys, other key order); the decoder must produce the known fields of `value`.
- Negative cases (truncated head, non-UTF-8 text, trailing bytes, missing keys) are asserted in each codec's own tests, not here.

## Provenance

Vector bytes must come from a tool independent of both codecs: frame headers assembled from the layout table with a general-purpose binary packer, and head CBOR encoded by a third-party CBOR library from dicts in the key order above. Never generate or "fix" a vector from a codec's own output. Cross-check head CBOR with a second CBOR implementation before committing.

## Why the TypeScript codec hand-rolls CBOR

Heads use only unsigned integers, text, arrays and maps, in definite, shortest form, plus skipping of unknown items to ignore unknown keys. That is under 200 lines, keeps the bridge Lambda free of a dependency, and gives exact control over the bytes the vectors pin, including rejection of indefinite lengths and of 64-bit arguments above the safe integer range.

## Drift rule

`node spec/check-drift.mjs` validates both files without importing either codec: schema, internal consistency (the header bytes agree with `type`, `direction`, `stream_id_hex` and `seq`), canonical CBOR (it carries its own small encoder and decoder), and coverage (every frame type in both directions, seq 0, 1, 2 and 2^32-1, empty, about 100 KB and exactly-at-cap payloads, an over-cap `expect_error` vector, unknown types, reserved flag bits, optional `query`, empty headers, duplicate header names, non-ASCII text, error with and without message). It exits non-zero on any problem and runs in CI.

A change to the wire format changes these files in the same commit as both codecs. Vectors are edited by regenerating them with an independent tool, never from a codec's own output.
