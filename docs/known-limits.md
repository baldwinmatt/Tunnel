# Known limits

Tracked at [issue #1](https://github.com/baldwinmatt/Tunnel/issues/1). Reasons and mechanisms are in the [spec](spec.md); this page is the list.

## Downloads are capped at 10 MB

A response declaring more than 10 MB gets an error page; a streamed one is aborted at 10 MB. There is no retransmit, so a download past the cap is refused rather than left to end short. The reason is in the spec under "Response size" in [Components](spec.md#3-components).

## Platform limits

| Limit | Value | Source |
| --- | --- | --- |
| Request body | 4 MB | protocol cap; larger uploads are beyond v1 |
| Response body | 10 MB, best effort | above |
| Streams per CLI | 8, of which 2 uploads | protocol cap |
| Response lifetime | clean cut at about 880 s | Lambda's 900 s invocation limit |
| Quiet stream | aborted after 120 s without `DATA` | idle ceiling |
| Visitor WebSocket | answered 501 | not in v1 |
| Visitor who leaves | detected only on the next write or the 30 s re-check; a chatty abandoned stream runs to the cap or the 880 s cut | Lambda gives no disconnect signal |
| Bridge concurrency | reserved 50 by default; excess requests are throttled | account needs 150 unreserved |
| Callers | browsers with a Google-backed Session; no webhooks or token-bearing scripts | not in v1 |

Section [Beyond v1](spec.md#12-beyond-v1) lists what lifts these.
