/**
 * An `ExportMetricsServiceRequest` encoded by the official protobuf library:
 * opentelemetry-proto 1.35.0 for Python (July 2025), from a script run with
 * `uv run`, T being 1765875682139425000:
 *
 * - a resource with `service.name` "web", `k8s.pod.name` "web-1", an int 3
 *   (`deployment.count`) and a pair with no value (`missing`); its scope
 *   `web` at `1.435.6`, with six metrics:
 *   1. a gauge `queue.depth` (unit `{items}`, description `depth`): at T,
 *      12.5 with `queue` "jobs" and an exemplar, trace id
 *      0123456789abcdef0123456789abcdef and span id fedcba9876543210; at
 *      T + 1000, the int 7 with `queue` "mail" and flags 1;
 *   2. a cumulative monotonic sum `requests` (unit `1`): at T, started a
 *      minute before, the int 100 with `route` "/a", its exemplars one with
 *      a 12-byte trace id and one with trace id
 *      00112233445566778899aabbccddeeff and a 4-byte span id;
 *   3. a delta histogram `latency` (unit `ms`): count 10, sum 234.5, buckets
 *      3, 4, 2 and 1 over bounds 10, 50 and 100, min 1, max 200;
 *   4. a cumulative exponential histogram `size` (unit `By`): count 10, sum
 *      11.5, scale 1, zero count 2, positive buckets 1, 2, 2 from offset 0,
 *      a negative bucket 3 at offset -1;
 *   5. a summary `rpc` (unit `s`): count 100, sum 500, quantiles 0.5 at 2.5
 *      and 0.99 at 9.9;
 *   6. `empty`, with no data;
 * - a second resource, none sent, a scope none sent, with a gauge
 *   `unset.time` whose one point is 1.0 with no time.
 */

export const OFFICIAL_METRICS_REQUEST = [
	"CpAFClMKFQoMc2VydmljZS5uYW1lEgUKA3dlYgoXCgxrOHMucG9kLm5hbWUSBwoFd2ViLTEKFgoQZGVwbG95bWVudC",
	"5jb3VudBICGAMKCQoHbWlzc2luZxK4BAoOCgN3ZWISBzEuNDM1LjYSkgEKC3F1ZXVlLmRlcHRoEgVkZXB0aBoHe2l0",
	"ZW1zfSpzCkoZ6Mhrr5OmgRghAAAAAAAAKUAqJRkAAAAAAAApQCII/ty6mHZUMhAqEAEjRWeJq83vASNFZ4mrze86Dw",
	"oFcXVldWUSBgoEam9icwolGdDMa6+TpoEYMQcAAAAAAAAAOg8KBXF1ZXVlEgYKBG1haWxAARJzCghyZXF1ZXN0cxoB",
	"MTpkCl4R6HAkt4WmgRgZ6Mhrr5OmgRgqGCIIAAAAAAAAAAAqDAAAAAAAAAAAAAAAACoYIgQAAAAAKhAAESIzRFVmd4",
	"iZqrvM3e7/MWQAAAAAAAAAOg0KBXJvdXRlEgQKAi9hEAIYARJ8CgdsYXRlbmN5GgJtc0ptCmkZ6Mhrr5OmgRghCgAA",
	"AAAAAAApAAAAAABQbUAyIAMAAAAAAAAABAAAAAAAAAACAAAAAAAAAAEAAAAAAAAAOhgAAAAAAAAkQAAAAAAAAElAAA",
	"AAAAAAWUBZAAAAAAAA8D9hAAAAAAAAaUAQARJECgRzaXplGgJCeVI4CjQZ6Mhrr5OmgRghCgAAAAAAAAApAAAAAAAA",
	"J0AwAjkCAAAAAAAAAEIFEgMBAgJKBQgBEgEDEAISTwoDcnBjGgFzWkUKQxnoyGuvk6aBGCFkAAAAAAAAACkAAAAAAE",
	"B/QDISCQAAAAAAAOA/EQAAAAAAAARAMhIJrkfhehSu7z8RzczMzMzMI0ASBwoFZW1wdHkKHRIbEhkKCnVuc2V0LnRp",
	"bWUqCwoJIQAAAAAAAPA/",
].join("");
