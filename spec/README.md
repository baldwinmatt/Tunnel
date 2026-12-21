# Golden vectors

The contract between the Rust codec (`tunnel-proto`) and the TypeScript codec (`lambdas/codec`). Both test suites read these files and must decode every vector to the stated fields and, unless marked `decode_only`, re-encode it to the stated bytes. Wire format: `docs/spec.md` section 4. Head encoding: text-key CBOR maps, as decided in the build decisions.

## `vectors/frames.json`

Array of objects:

| Field | Meaning |
|---|---|
| `name` | Unique. |
| `type` | Frame type byte as an integer. Unknown values are deliberate vectors. |
| `direction` | `to_cli` (flag bit 0 = 0) or `to_bridge` (bit 0 = 1). |
| `stream_id_hex` | 8 bytes. |
| `seq` | u32. |
| `payload_hex`, `bytes_hex` | Payload and the whole frame (14-byte header + payload), lowercase hex. |
| `payload_repeat`, `header_hex` | Replace the two fields above for large payloads: payload is `byte_hex` repeated `count` times, and `header_hex` is the 14 header bytes. |
| `decode_only` | Optional. Bytes carry reserved flag bits, so re-encoding writes them as 0 and will not match. |

The payload cap used by the vectors is "at most 100 KB". The TypeScript codec enforces 102400 bytes. The large vector is 100000 bytes so it is valid under either reading.

## `vectors/heads.json`

Array of `{name, kind, value, cbor_hex}` with `kind` one of `request`, `response`, `error`, and optional `decode_only`.

- Request `{method, path, query?, headers}`; response `{status, headers}`; error `{code, message?}`. `headers` is an ordered array of `[name, value]` text pairs, duplicates kept in order. `path` excludes the query. `query` is omitted when absent and kept when empty.
- Encoders write keys in the order listed above, integers in shortest form, and definite lengths only. Decoders accept any key order, any valid integer width, and ignore unknown keys.
- `decode_only` vectors are not canonical (extra keys, other key order); the decoder must produce the known fields of `value`.
- Negative cases (truncated head, non-UTF-8 text, trailing bytes, missing keys) are asserted in each codec's own tests, not here.

## How the vectors were produced and cross-checked

1. Frame bytes were assembled with Python `struct` (`>BB8sI`) from the spec layout, not by the TypeScript codec. The `ACK` and boundary-seq entries were also checked by hand against the layout table.
2. Head CBOR was encoded with Python `cbor2` from dicts in the key order above, and hand-checked for the minimal cases (`request_minimal` is `a3` map(3), `66 "method"`, `63 "GET"`, `64 "path"`, `61 "/"`, `67 "headers"`, `80`).
3. A second implementation, the `cborg` npm library run from a throwaway script outside the repo, decoded every head vector to `value` and re-encoded every non-`decode_only` vector to identical hex (with map keys left in insertion order).
4. The TypeScript codec was then run against the vectors and agreed without any vector being adjusted to fit it.

## Drift rule

`node spec/check-drift.mjs` validates both files without importing either codec: schema, internal consistency (the header bytes agree with `type`, `direction`, `stream_id_hex` and `seq`), canonical CBOR (it carries its own small encoder and decoder), and coverage (every frame type in both directions, seq 0, 1, 2 and 2^32-1, empty and about 100 KB payloads, unknown types, reserved flag bits, optional `query`, empty headers, duplicate header names, non-ASCII text, error with and without message). It exits non-zero on any problem and runs in CI.

A change to the wire format changes these files in the same commit as both codecs. Vectors are edited by regenerating them with an independent tool, never from a codec's own output.
