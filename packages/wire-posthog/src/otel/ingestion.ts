/**
 * An OTLP/HTTP trace export's body, decoded: gzip or no encoding, protobuf or
 * JSON by content type.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: `parse_request` and
 * `patch_otel_json` in rust/capture/src/otel/ingestion.rs.
 */

import { inflateCapped } from "../limits.ts";
import { WireDecodeError } from "../types.ts";
import { OtlpJsonError, readExportTraceServiceRequest } from "./json.ts";
import type { ExportTraceServiceRequest } from "./model.ts";
import { decodeExportTraceServiceRequest, ProtobufError } from "./protobuf.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface ParsedExport {
	request: ExportTraceServiceRequest;
	/** The body's size once decompressed. */
	bytes: number;
}

export async function parseOtlpRequest(
	body: Uint8Array,
	headers: Headers,
	bodyLimit: number,
): Promise<ParsedExport> {
	const contentEncoding = headers.get("content-encoding") ?? "";
	let bytes = body;
	if (contentEncoding.toLowerCase() === "gzip") {
		bytes = await inflateCapped(body, "gzip", bodyLimit).catch((error: unknown) => {
			if (error instanceof WireDecodeError && error.status === 413) {
				throw new WireDecodeError(
					`maximum event size exceeded: Decompressed payload would exceed ${bodyLimit} bytes`,
					413,
				);
			}
			throw new WireDecodeError("failed to decode request: invalid GZIP data", 400);
		});
	} else if (contentEncoding !== "") {
		throw new WireDecodeError(
			`failed to decode request: Unsupported content-encoding: ${contentEncoding}`,
			400,
		);
	}

	const contentType = headers.get("content-type") ?? "";
	if (contentType.startsWith("application/x-protobuf")) {
		try {
			return { request: decodeExportTraceServiceRequest(bytes), bytes: bytes.length };
		} catch (error) {
			if (error instanceof ProtobufError) {
				throw new WireDecodeError(
					`failed to parse request: Invalid protobuf: ${error.message}`,
					400,
				);
			}
			throw error;
		}
	}
	if (contentType.startsWith("application/json")) {
		let json: unknown;
		try {
			json = JSON.parse(utf8.decode(bytes));
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new WireDecodeError(`failed to parse request: Invalid JSON: ${reason}`, 400);
		}
		try {
			return { request: readExportTraceServiceRequest(json), bytes: bytes.length };
		} catch (error) {
			if (error instanceof OtlpJsonError) {
				throw new WireDecodeError(
					`failed to parse request: Invalid OTLP trace format: ${error.message}`,
					400,
				);
			}
			throw error;
		}
	}
	throw new WireDecodeError(
		"failed to decode request: Content-Type must be application/x-protobuf or application/json",
		400,
	);
}
