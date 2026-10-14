/**
 * An `ExportLogsServiceRequest` encoded by the official protobuf library:
 * opentelemetry-proto 1.35.0 for Python (July 2025), from this
 * script's request, run with `uv run`:
 *
 * - a resource with `service.name` "web", `k8s.pod.name` "web-1", an int 3
 *   (`deployment.count`), a double 0.5 (`ratio`), a bool (`enabled`), bytes
 *   00 01 fe ff (`blob`), an empty `AnyValue` (`empty`) and a pair with no
 *   value (`missing`); its scope `web` at `1.435.6`, with four records:
 *   1. at 1765875682139425000 (observed 1765875682200000000), severity text
 *      `WARNING`, body "GET /api/thing 200", attributes `http.method` "GET",
 *      `http.status_code` 200, `tags` ["a/b", -7, an empty value], `user`
 *      {id: 5, name: "Ann", gone: no value}, flags 0x101, trace id
 *      0123456789abcdef0123456789abcdef, span id fedcba9876543210, event name
 *      `request`;
 *   2. at 1765875682139426000, severity number 17, body
 *      `{"level": "info", "msg": "hi"}`;
 *   3. severity number 30, body {a: 1.0, b: [false]}, a 12-byte trace id
 *      and an 8-byte span id of zeros;
 *   4. nothing set;
 * - a second resource, none sent, with one record whose body is the int 42.
 */

export const OFFICIAL_LOGS_REQUEST = [
	"CvEDCpEBChUKDHNlcnZpY2UubmFtZRIFCgN3ZWIKFwoMazhzLnBvZC5uYW1lEgcKBXdlYi0xChYKEGRlcGxveW1l",
	"bnQuY291bnQSAhgDChIKBXJhdGlvEgkhAAAAAAAA4D8KDQoHZW5hYmxlZBICEAEKDgoEYmxvYhIGOgQAAf7/CgkK",
	"BWVtcHR5EgAKCQoHbWlzc2luZxLaAgoOCgN3ZWISBzEuNDM1LjYS2QEJ6Mhrr5OmgRgaB1dBUk5JTkcqFAoSR0VU",
	"IC9hcGkvdGhpbmcgMjAwMhQKC2h0dHAubWV0aG9kEgUKA0dFVDIXChBodHRwLnN0YXR1c19jb2RlEgMYyAEyIAoE",
	"dGFncxIYKhYKBQoDYS9iCgsY+f//////////AQoAMisKBHVzZXISIzIhCggKAmlkEgIYBQoNCgRuYW1lEgUKA0Fu",
	"bgoGCgRnb25lRQEBAABKEAEjRWeJq83vASNFZ4mrze9SCP7cuph2VDIQWQAWCLOTpoEYYgdyZXF1ZXN0Ei0J0Mxr",
	"r5OmgRgQESogCh57ImxldmVsIjogImluZm8iLCAibXNnIjogImhpIn0SOxAeKh8yHQoOCgFhEgkhAAAAAAAA8D8K",
	"CwoBYhIGKgQKAhAASgwAAAAAAAAAAAAAAABSCAAAAAAAAAAAEgAKCBIGEgQqAhgq",
].join("");
