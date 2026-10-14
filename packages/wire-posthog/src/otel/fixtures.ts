/**
 * Real OTLP exports to /i/v0/ai/otel, recorded on 2026-09-19 against a local
 * server: the exporters' own bytes and headers. The recorders are in the
 * session scratchpad, not the repository; see the NOTICE for what produced
 * each. `expected` is the official protobuf library's decode of the body
 * (opentelemetry-proto 1.44.0, google.protobuf.json_format), rendered as
 * OTLP/JSON: hex ids, integer enums.
 */

export interface RecordedExport {
	source: string;
	contentType: string;
	contentEncoding: string | null;
	userAgent: string;
	body: string;
	expected?: unknown;
}

export function bodyOf(recorded: RecordedExport): Uint8Array {
	return Uint8Array.from(atob(recorded.body), (char) => char.charCodeAt(0));
}

export const vercelJson: RecordedExport = {
	source:
		"@posthog/ai 8.13.0's PostHogSpanProcessor (@opentelemetry/exporter-trace-otlp-http 0.222.0: OTLP/HTTP JSON) around a Vercel AI SDK 5.0.261 generateText call on a mock model, with telemetry metadata",
	contentType: "application/json",
	contentEncoding: null,
	userAgent: "OTel-OTLP-Exporter-JavaScript/0.222.0",
	body:
		"eyJyZXNvdXJjZVNwYW5zIjpbeyJyZXNvdXJjZSI6eyJhdHRyaWJ1dGVzIjpbeyJrZXkiOiJzZXJ2aWNlLm5hbWUi" +
		"LCJ2YWx1ZSI6eyJzdHJpbmdWYWx1ZSI6ImZpeHR1cmUtdmVyY2VsIn19XSwiZHJvcHBlZEF0dHJpYnV0ZXNDb3Vu" +
		"dCI6MH0sInNjb3BlU3BhbnMiOlt7InNjb3BlIjp7Im5hbWUiOiJhaSJ9LCJzcGFucyI6W3sidHJhY2VJZCI6IjYw" +
		"Nzc2OTkyODgwYWVhYzIyYjkzODU4NzllZmVmYzdhIiwic3BhbklkIjoiNWE3ODU3ZGU0N2U5NDkwNiIsInBhcmVu" +
		"dFNwYW5JZCI6IjIwNmIzNjZiODkzMDk3YTYiLCJuYW1lIjoiYWkuZ2VuZXJhdGVUZXh0LmRvR2VuZXJhdGUiLCJr" +
		"aW5kIjoxLCJzdGFydFRpbWVVbml4TmFubyI6IjE3ODk4MjY4Njk2MjYwMDAwMDAiLCJlbmRUaW1lVW5peE5hbm8i" +
		"OiIxNzg5ODI2ODY5NjMxMTI2ODc1IiwiYXR0cmlidXRlcyI6W3sia2V5Ijoib3BlcmF0aW9uLm5hbWUiLCJ2YWx1" +
		"ZSI6eyJzdHJpbmdWYWx1ZSI6ImFpLmdlbmVyYXRlVGV4dC5kb0dlbmVyYXRlIGNhcGl0YWwtbG9va3VwIn19LHsi" +
		"a2V5IjoicmVzb3VyY2UubmFtZSIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoiY2FwaXRhbC1sb29rdXAifX0seyJr" +
		"ZXkiOiJhaS5vcGVyYXRpb25JZCIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoiYWkuZ2VuZXJhdGVUZXh0LmRvR2Vu" +
		"ZXJhdGUifX0seyJrZXkiOiJhaS50ZWxlbWV0cnkuZnVuY3Rpb25JZCIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoi" +
		"Y2FwaXRhbC1sb29rdXAifX0seyJrZXkiOiJhaS5tb2RlbC5wcm92aWRlciIsInZhbHVlIjp7InN0cmluZ1ZhbHVl" +
		"Ijoib3BlbmFpLmNoYXQifX0seyJrZXkiOiJhaS5tb2RlbC5pZCIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoiZ3B0" +
		"LTRvLW1pbmkifX0seyJrZXkiOiJhaS5zZXR0aW5ncy5tYXhSZXRyaWVzIiwidmFsdWUiOnsiaW50VmFsdWUiOjJ9" +
		"fSx7ImtleSI6ImFpLnRlbGVtZXRyeS5tZXRhZGF0YS5wb3N0aG9nX2Rpc3RpbmN0X2lkIiwidmFsdWUiOnsic3Ry" +
		"aW5nVmFsdWUiOiJ1c2VyLTQyIn19LHsia2V5IjoiYWkudGVsZW1ldHJ5Lm1ldGFkYXRhLnBvc3Rob2dfcGxhbiIs" +
		"InZhbHVlIjp7InN0cmluZ1ZhbHVlIjoicHJvIn19LHsia2V5IjoiYWkudGVsZW1ldHJ5Lm1ldGFkYXRhLiRhaV9z" +
		"ZXNzaW9uX2lkIiwidmFsdWUiOnsic3RyaW5nVmFsdWUiOiJzZXNzaW9uLTcifX0seyJrZXkiOiJhaS5yZXF1ZXN0" +
		"LmhlYWRlcnMudXNlci1hZ2VudCIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoiYWkvNS4wLjI2MSJ9fSx7ImtleSI6" +
		"ImFpLnByb21wdC5tZXNzYWdlcyIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoiW3tcInJvbGVcIjpcInN5c3RlbVwi" +
		"LFwiY29udGVudFwiOlwiWW91IGFuc3dlciBnZW9ncmFwaHkgcXVlc3Rpb25zLlwifSx7XCJyb2xlXCI6XCJ1c2Vy" +
		"XCIsXCJjb250ZW50XCI6W3tcInR5cGVcIjpcInRleHRcIixcInRleHRcIjpcIldoYXQgaXMgdGhlIGNhcGl0YWwg" +
		"b2YgRnJhbmNlP1wifV19XSJ9fSx7ImtleSI6Imdlbl9haS5zeXN0ZW0iLCJ2YWx1ZSI6eyJzdHJpbmdWYWx1ZSI6" +
		"Im9wZW5haS5jaGF0In19LHsia2V5IjoiZ2VuX2FpLnJlcXVlc3QubW9kZWwiLCJ2YWx1ZSI6eyJzdHJpbmdWYWx1" +
		"ZSI6ImdwdC00by1taW5pIn19LHsia2V5IjoiYWkucmVzcG9uc2UuZmluaXNoUmVhc29uIiwidmFsdWUiOnsic3Ry" +
		"aW5nVmFsdWUiOiJzdG9wIn19LHsia2V5IjoiYWkucmVzcG9uc2UudGV4dCIsInZhbHVlIjp7InN0cmluZ1ZhbHVl" +
		"IjoiUGFyaXMgaXMgdGhlIGNhcGl0YWwgb2YgRnJhbmNlLiJ9fSx7ImtleSI6ImFpLnJlc3BvbnNlLmlkIiwidmFs" +
		"dWUiOnsic3RyaW5nVmFsdWUiOiJyZXNwLTEifX0seyJrZXkiOiJhaS5yZXNwb25zZS5tb2RlbCIsInZhbHVlIjp7" +
		"InN0cmluZ1ZhbHVlIjoiZ3B0LTRvLW1pbmktMjAyNC0wNy0xOCJ9fSx7ImtleSI6ImFpLnJlc3BvbnNlLnRpbWVz" +
		"dGFtcCIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoiMTk3MC0wMS0wMVQwMDowMDowMC4wMDBaIn19LHsia2V5Ijoi" +
		"YWkudXNhZ2UucHJvbXB0VG9rZW5zIiwidmFsdWUiOnsiaW50VmFsdWUiOjIxfX0seyJrZXkiOiJhaS51c2FnZS5j" +
		"b21wbGV0aW9uVG9rZW5zIiwidmFsdWUiOnsiaW50VmFsdWUiOjh9fSx7ImtleSI6Imdlbl9haS5yZXNwb25zZS5m" +
		"aW5pc2hfcmVhc29ucyIsInZhbHVlIjp7ImFycmF5VmFsdWUiOnsidmFsdWVzIjpbeyJzdHJpbmdWYWx1ZSI6InN0" +
		"b3AifV19fX0seyJrZXkiOiJnZW5fYWkucmVzcG9uc2UuaWQiLCJ2YWx1ZSI6eyJzdHJpbmdWYWx1ZSI6InJlc3At" +
		"MSJ9fSx7ImtleSI6Imdlbl9haS5yZXNwb25zZS5tb2RlbCIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoiZ3B0LTRv" +
		"LW1pbmktMjAyNC0wNy0xOCJ9fSx7ImtleSI6Imdlbl9haS51c2FnZS5pbnB1dF90b2tlbnMiLCJ2YWx1ZSI6eyJp" +
		"bnRWYWx1ZSI6MjF9fSx7ImtleSI6Imdlbl9haS51c2FnZS5vdXRwdXRfdG9rZW5zIiwidmFsdWUiOnsiaW50VmFs" +
		"dWUiOjh9fV0sImRyb3BwZWRBdHRyaWJ1dGVzQ291bnQiOjAsImV2ZW50cyI6W10sImRyb3BwZWRFdmVudHNDb3Vu" +
		"dCI6MCwic3RhdHVzIjp7ImNvZGUiOjB9LCJsaW5rcyI6W10sImRyb3BwZWRMaW5rc0NvdW50IjowLCJmbGFncyI6" +
		"MjU3fSx7InRyYWNlSWQiOiI2MDc3Njk5Mjg4MGFlYWMyMmI5Mzg1ODc5ZWZlZmM3YSIsInNwYW5JZCI6IjIwNmIz" +
		"NjZiODkzMDk3YTYiLCJuYW1lIjoiYWkuZ2VuZXJhdGVUZXh0Iiwia2luZCI6MSwic3RhcnRUaW1lVW5peE5hbm8i" +
		"OiIxNzg5ODI2ODY5NjIyMDAwMDAwIiwiZW5kVGltZVVuaXhOYW5vIjoiMTc4OTgyNjg2OTYzMzA4NTAwMCIsImF0" +
		"dHJpYnV0ZXMiOlt7ImtleSI6Im9wZXJhdGlvbi5uYW1lIiwidmFsdWUiOnsic3RyaW5nVmFsdWUiOiJhaS5nZW5l" +
		"cmF0ZVRleHQgY2FwaXRhbC1sb29rdXAifX0seyJrZXkiOiJyZXNvdXJjZS5uYW1lIiwidmFsdWUiOnsic3RyaW5n" +
		"VmFsdWUiOiJjYXBpdGFsLWxvb2t1cCJ9fSx7ImtleSI6ImFpLm9wZXJhdGlvbklkIiwidmFsdWUiOnsic3RyaW5n" +
		"VmFsdWUiOiJhaS5nZW5lcmF0ZVRleHQifX0seyJrZXkiOiJhaS50ZWxlbWV0cnkuZnVuY3Rpb25JZCIsInZhbHVl" +
		"Ijp7InN0cmluZ1ZhbHVlIjoiY2FwaXRhbC1sb29rdXAifX0seyJrZXkiOiJhaS5tb2RlbC5wcm92aWRlciIsInZh" +
		"bHVlIjp7InN0cmluZ1ZhbHVlIjoib3BlbmFpLmNoYXQifX0seyJrZXkiOiJhaS5tb2RlbC5pZCIsInZhbHVlIjp7" +
		"InN0cmluZ1ZhbHVlIjoiZ3B0LTRvLW1pbmkifX0seyJrZXkiOiJhaS5zZXR0aW5ncy5tYXhSZXRyaWVzIiwidmFs" +
		"dWUiOnsiaW50VmFsdWUiOjJ9fSx7ImtleSI6ImFpLnRlbGVtZXRyeS5tZXRhZGF0YS5wb3N0aG9nX2Rpc3RpbmN0" +
		"X2lkIiwidmFsdWUiOnsic3RyaW5nVmFsdWUiOiJ1c2VyLTQyIn19LHsia2V5IjoiYWkudGVsZW1ldHJ5Lm1ldGFk" +
		"YXRhLnBvc3Rob2dfcGxhbiIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoicHJvIn19LHsia2V5IjoiYWkudGVsZW1l" +
		"dHJ5Lm1ldGFkYXRhLiRhaV9zZXNzaW9uX2lkIiwidmFsdWUiOnsic3RyaW5nVmFsdWUiOiJzZXNzaW9uLTcifX0s" +
		"eyJrZXkiOiJhaS5yZXF1ZXN0LmhlYWRlcnMudXNlci1hZ2VudCIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoiYWkv" +
		"NS4wLjI2MSJ9fSx7ImtleSI6ImFpLnByb21wdCIsInZhbHVlIjp7InN0cmluZ1ZhbHVlIjoie1wic3lzdGVtXCI6" +
		"XCJZb3UgYW5zd2VyIGdlb2dyYXBoeSBxdWVzdGlvbnMuXCIsXCJwcm9tcHRcIjpcIldoYXQgaXMgdGhlIGNhcGl0" +
		"YWwgb2YgRnJhbmNlP1wifSJ9fSx7ImtleSI6ImFpLnJlc3BvbnNlLmZpbmlzaFJlYXNvbiIsInZhbHVlIjp7InN0" +
		"cmluZ1ZhbHVlIjoic3RvcCJ9fSx7ImtleSI6ImFpLnJlc3BvbnNlLnRleHQiLCJ2YWx1ZSI6eyJzdHJpbmdWYWx1" +
		"ZSI6IlBhcmlzIGlzIHRoZSBjYXBpdGFsIG9mIEZyYW5jZS4ifX0seyJrZXkiOiJhaS51c2FnZS5wcm9tcHRUb2tl" +
		"bnMiLCJ2YWx1ZSI6eyJpbnRWYWx1ZSI6MjF9fSx7ImtleSI6ImFpLnVzYWdlLmNvbXBsZXRpb25Ub2tlbnMiLCJ2" +
		"YWx1ZSI6eyJpbnRWYWx1ZSI6OH19XSwiZHJvcHBlZEF0dHJpYnV0ZXNDb3VudCI6MCwiZXZlbnRzIjpbXSwiZHJv" +
		"cHBlZEV2ZW50c0NvdW50IjowLCJzdGF0dXMiOnsiY29kZSI6MH0sImxpbmtzIjpbXSwiZHJvcHBlZExpbmtzQ291" +
		"bnQiOjAsImZsYWdzIjoyNTd9XX1dfV19",
};

export const genaiProtoGzip: RecordedExport = {
	source:
		"@opentelemetry/exporter-trace-otlp-proto 0.222.0 with gzip, around hand-built gen_ai semantic-convention spans: an agent root, a chat, a failed chat with an exception event, and an HTTP span",
	contentType: "application/x-protobuf",
	contentEncoding: "gzip",
	userAgent: "OTel-OTLP-Exporter-JavaScript/0.222.0",
	body:
		"H4sIAAAAAAAAE5WTsW8URxTG92xjn5/NYa+BnC0lXg2FiXW3siwLYaeIEmRZWRNhAggJdFzGu893I/tmhpm3lg9k" +
		"UUVpUkaRC6QoFQ1EUKUiUgookNJSuci/kHSJKNB4l/MZ7Ai6nd3vze+9730LLwEWYRKGLZpNEWMoeQv9E3B8TWxR" +
		"arDaQMkFBDCmlaWmaoSJsCRkTHWR+IMwkFo01fn5Ec//AWAQBvI6//ExGFl+wpaXnq7/98+9gVdPvv+r6Bd3Tjz6" +
		"7Zp6/i8r/nzmz2N/X9i9Mj0UNzkFDU3VOTVTmPd+Wv6o9PvL8hfsj+whmoRTDZR1LkKl0XASSmZd9kOfq40COJkL" +
		"tFGbIkGTfS9Cv9Ku/S6FwdspWgpbKsENp8jAUaUDMWi1khZzyRiMZpLq7MzsXHXmfHXmXDQJ47k6tbyBoZA6pTqp" +
		"dZTW7ylPRwFMHBColA4oBqIKfPI2cE1IYZt1g9wqaX2YLkI/9FlSOmJQcgtCE/IkMWitPwIlrvcskVyEsWpF2Blh" +
		"r52whdaxrX8Ropt3mVEbyBaY2xerMM0NWbZw8y6jtnbvCbeIVVisJKEktsCuN9FgIGzQagfKJGg+Z9u17Vp0D06/" +
		"WcfeUPschHifw60Vlrik94J9RYFtCm0DUglvh2y7VmEH7GALzBnBtmvRUsdb27aErbqQlkwau2BY/1OY+h/Olxis" +
		"GoFrjrDifetp705P2fuuUCh4nv+457DInql9trtz8tnue0T2mvz6gyN7VCADGG8S6f10WOKU2nqsEvR7y496V7wb" +
		"yeAvpYzoD+JWjNqBJhiUOofQGeGy8g0nvChaghaNUWbiLIzua/IFuqhfVSpocdkO8rZskJk04g8bThhsuCswKffk" +
		"lqnDHPsRfr11/vL9ZpdjfSuXrlztturFw/zv/hjG8jlzH5CaKnFGuZJ3dvSgcBixwykLuanWsc4bKCmwqdbKUHVV" +
		"UTd79unljD111JpKMNx9UcRgNBfunTPRcRjqArzd6Wt9yEwDWQUAAA==",
	expected: JSON.parse(
		'{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"fixture-genai"}},{"key":"posthog.distinct_id","value":{"stringValue":"user-99"}}]},"scopeSpans":[{"scope":{"name":"fixture"},"spans":[{"attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"chat"}},{"key":"gen_ai.provider.name","value":{"stringValue":"openai"}},{"key":"gen_ai.request.model","value":{"stringValue":"gpt-4o"}},{"key":"gen_ai.response.model","value":{"stringValue":"gpt-4o-2024-08-06"}},{"key":"gen_ai.usage.input_tokens","value":{"intValue":"42"}},{"key":"gen_ai.usage.output_tokens","value":{"intValue":"7"}},{"key":"gen_ai.response.finish_reasons","value":{"arrayValue":{"values":[{"stringValue":"stop"}]}}},{"key":"server.address","value":{"stringValue":"api.openai.com"}},{"key":"gen_ai.input.messages","value":{"stringValue":"[{\\"role\\":\\"user\\",\\"parts\\":[{\\"type\\":\\"text\\",\\"content\\":\\"Where is my order?\\"}]}]"}},{"key":"gen_ai.output.messages","value":{"stringValue":"[{\\"role\\":\\"assistant\\",\\"parts\\":[{\\"type\\":\\"text\\",\\"content\\":\\"It ships today.\\"}],\\"finish_reason\\":\\"stop\\"}]"}},{"key":"gen_ai.system_instructions","value":{"stringValue":"[{\\"type\\":\\"text\\",\\"content\\":\\"Be brief.\\"}]"}}],"endTimeUnixNano":"1789826869656011042","flags":257,"kind":1,"name":"chat gpt-4o","parentSpanId":"9f23cd05f143dc53","spanId":"980fadb7556fc6f9","startTimeUnixNano":"1789826869656000000","status":{},"traceId":"4bb1224b47bd6bfaf27f07fcb187e008"},{"attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"chat"}},{"key":"gen_ai.request.model","value":{"stringValue":"gpt-4o"}},{"key":"http.response.status_code","value":{"intValue":"429"}}],"endTimeUnixNano":"1789826869656120917","events":[{"attributes":[{"key":"exception.type","value":{"stringValue":"RateLimitError"}},{"key":"exception.message","value":{"stringValue":"Too many requests"}}],"name":"exception","timeUnixNano":"1789826869656096417"}],"flags":257,"kind":1,"name":"chat gpt-4o","parentSpanId":"9f23cd05f143dc53","spanId":"235d3bdc9814c5dc","startTimeUnixNano":"1789826869656000000","status":{"code":2,"message":"rate limited"},"traceId":"4bb1224b47bd6bfaf27f07fcb187e008"},{"attributes":[{"key":"http.request.method","value":{"stringValue":"POST"}}],"endTimeUnixNano":"1789826869656005834","flags":257,"kind":1,"name":"POST","parentSpanId":"9f23cd05f143dc53","spanId":"940aae5e38519c68","startTimeUnixNano":"1789826869656000000","status":{},"traceId":"4bb1224b47bd6bfaf27f07fcb187e008"},{"attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"invoke_agent"}},{"key":"gen_ai.agent.name","value":{"stringValue":"support-bot"}}],"endTimeUnixNano":"1789826869656403250","flags":257,"kind":1,"name":"invoke_agent support-bot","spanId":"9f23cd05f143dc53","startTimeUnixNano":"1789826869656000000","status":{},"traceId":"4bb1224b47bd6bfaf27f07fcb187e008"}]}]}]}',
	),
};

export const pythonProto: RecordedExport = {
	source:
		"posthog-python 7.58.0's PostHogSpanProcessor (opentelemetry-exporter-otlp-proto-http 1.44.0: protobuf, uncompressed) around OpenLLMetry- and pydantic-ai-shaped spans",
	contentType: "application/x-protobuf",
	contentEncoding: null,
	userAgent: "OTel-OTLP-Exporter-Python/1.44.0",
	body:
		"CqQMCucBCiIKFnRlbGVtZXRyeS5zZGsubGFuZ3VhZ2USCAoGcHl0aG9uCiUKEnRlbGVtZXRyeS5zZGsubmFtZRIP" +
		"Cg1vcGVudGVsZW1ldHJ5CiEKFXRlbGVtZXRyeS5zZGsudmVyc2lvbhIICgYxLjQ0LjAKPQoTc2VydmljZS5pbnN0" +
		"YW5jZS5pZBImCiRmZTFlOWI4My1lNGNhLTQwMzUtODhjNy1lZjdhNDE0YTQ1MWIKIAoMc2VydmljZS5uYW1lEhAK" +
		"DmZpeHR1cmUtcHl0aG9uChYKB3VzZXIuaWQSCwoJcHktdXNlci0xErcKCgkKB2ZpeHR1cmUSowUKEOmZOZ7sGDyA" +
		"xixi/bGUV64SCLsZm8yynRNqKgtvcGVuYWkuY2hhdDABOQDFQ3W8vNYYQaBRRHW8vNYYShoKEGxsbS5yZXF1ZXN0" +
		"LnR5cGUSBgoEY2hhdEoZCg1nZW5fYWkuc3lzdGVtEggKBm9wZW5haUolChRnZW5fYWkucmVxdWVzdC5tb2RlbBIN" +
		"CgtncHQtNG8tbWluaUoxChVnZW5fYWkucmVzcG9uc2UubW9kZWwSGAoWZ3B0LTRvLW1pbmktMjAyNC0wNy0xOEog" +
		"ChRnZW5fYWkucHJvbXB0LjAucm9sZRIICgZzeXN0ZW1KKwoXZ2VuX2FpLnByb21wdC4wLmNvbnRlbnQSEAoOWW91" +
		"IGFyZSB0ZXJzZS5KHgoUZ2VuX2FpLnByb21wdC4xLnJvbGUSBgoEdXNlckojChdnZW5fYWkucHJvbXB0LjEuY29u" +
		"dGVudBIICgZTYXkgaGlKJwoYZ2VuX2FpLmNvbXBsZXRpb24uMC5yb2xlEgsKCWFzc2lzdGFudEokChtnZW5fYWku" +
		"Y29tcGxldGlvbi4wLmNvbnRlbnQSBQoDSGkuSisKIWdlbl9haS5jb21wbGV0aW9uLjAuZmluaXNoX3JlYXNvbhIG" +
		"CgRzdG9wSiAKGmdlbl9haS51c2FnZS5wcm9tcHRfdG9rZW5zEgIYDEokCh5nZW5fYWkudXNhZ2UuY29tcGxldGlv" +
		"bl90b2tlbnMSAhgCShwKFmxsbS51c2FnZS50b3RhbF90b2tlbnMSAhgOSjcKLXRyYWNlbG9vcC5hc3NvY2lhdGlv" +
		"bi5wcm9wZXJ0aWVzLnBvc3Rob2dfcGxhbhIGCgR0ZWFtShwKE3RyYWNlbG9vcC5zcGFuLmtpbmQSBQoDbGxtegCF" +
		"AQABAAASgwIKEDeUXAqaTFeRZxMowcasy08SCNRFbNK5grAgIgiJnGvVFaYCSioUcnVubmluZyB0b29sOiByZWZ1" +
		"bmQwATnIbkV1vLzWGEFIrUV1vLzWGEolCgtsb2dmaXJlLm1zZxIWChRydW5uaW5nIHRvb2w6IHJlZnVuZEocChBn" +
		"ZW5fYWkudG9vbC5uYW1lEggKBnJlZnVuZEofChNnZW5fYWkudG9vbC5jYWxsLmlkEggKBmNhbGxfMUogCg50b29s" +
		"X2FyZ3VtZW50cxIOCgx7Im9yZGVyIjogN31KHwoNdG9vbF9yZXNwb25zZRIOCgx7Im9rIjogdHJ1ZX16AhgBhQEA" +
		"AQAAEv0CChA3lFwKmkxXkWcTKMHGrMtPEgiJnGvVFaYCSioJYWdlbnQgcnVuMAE5EOZEdby81hhBWNRFdby81hhK" +
		"IgoLbG9nZmlyZS5tc2cSEwoRc3VwcG9ydF9hZ2VudCBydW5KJAoRZ2VuX2FpLmFnZW50Lm5hbWUSDwoNc3VwcG9y" +
		"dF9hZ2VudEoWCgptb2RlbF9uYW1lEggKBmdwdC00b0q4AQoYcHlkYW50aWNfYWkuYWxsX21lc3NhZ2VzEpsBCpgB" +
		"W3sicm9sZSI6ICJ1c2VyIiwgInBhcnRzIjogW3sidHlwZSI6ICJ0ZXh0IiwgImNvbnRlbnQiOiAiUmVmdW5kIG9y" +
		"ZGVyIDcifV19LCB7InJvbGUiOiAiYXNzaXN0YW50IiwgInBhcnRzIjogW3sidHlwZSI6ICJ0ZXh0IiwgImNvbnRl" +
		"bnQiOiAiUmVmdW5kZWQuIn1dfV1KGwoMZmluYWxfcmVzdWx0EgsKCVJlZnVuZGVkLnoAhQEAAQAA",
	expected: JSON.parse(
		'{"resourceSpans":[{"resource":{"attributes":[{"key":"telemetry.sdk.language","value":{"stringValue":"python"}},{"key":"telemetry.sdk.name","value":{"stringValue":"opentelemetry"}},{"key":"telemetry.sdk.version","value":{"stringValue":"1.44.0"}},{"key":"service.instance.id","value":{"stringValue":"fe1e9b83-e4ca-4035-88c7-ef7a414a451b"}},{"key":"service.name","value":{"stringValue":"fixture-python"}},{"key":"user.id","value":{"stringValue":"py-user-1"}}]},"scopeSpans":[{"scope":{"name":"fixture"},"spans":[{"attributes":[{"key":"llm.request.type","value":{"stringValue":"chat"}},{"key":"gen_ai.system","value":{"stringValue":"openai"}},{"key":"gen_ai.request.model","value":{"stringValue":"gpt-4o-mini"}},{"key":"gen_ai.response.model","value":{"stringValue":"gpt-4o-mini-2024-07-18"}},{"key":"gen_ai.prompt.0.role","value":{"stringValue":"system"}},{"key":"gen_ai.prompt.0.content","value":{"stringValue":"You are terse."}},{"key":"gen_ai.prompt.1.role","value":{"stringValue":"user"}},{"key":"gen_ai.prompt.1.content","value":{"stringValue":"Say hi"}},{"key":"gen_ai.completion.0.role","value":{"stringValue":"assistant"}},{"key":"gen_ai.completion.0.content","value":{"stringValue":"Hi."}},{"key":"gen_ai.completion.0.finish_reason","value":{"stringValue":"stop"}},{"key":"gen_ai.usage.prompt_tokens","value":{"intValue":"12"}},{"key":"gen_ai.usage.completion_tokens","value":{"intValue":"2"}},{"key":"llm.usage.total_tokens","value":{"intValue":"14"}},{"key":"traceloop.association.properties.posthog_plan","value":{"stringValue":"team"}},{"key":"traceloop.span.kind","value":{"stringValue":"llm"}}],"endTimeUnixNano":"1789825419533636000","flags":256,"kind":1,"name":"openai.chat","spanId":"bb199bccb29d136a","startTimeUnixNano":"1789825419533600000","status":{},"traceId":"e999399eec183c80c62c62fdb19457ae"},{"attributes":[{"key":"logfire.msg","value":{"stringValue":"running tool: refund"}},{"key":"gen_ai.tool.name","value":{"stringValue":"refund"}},{"key":"gen_ai.tool.call.id","value":{"stringValue":"call_1"}},{"key":"tool_arguments","value":{"stringValue":"{\\"order\\": 7}"}},{"key":"tool_response","value":{"stringValue":"{\\"ok\\": true}"}}],"endTimeUnixNano":"1789825419533725000","flags":256,"kind":1,"name":"running tool: refund","parentSpanId":"899c6bd515a6024a","spanId":"d4456cd2b982b020","startTimeUnixNano":"1789825419533709000","status":{"code":1},"traceId":"37945c0a9a4c5791671328c1c6accb4f"},{"attributes":[{"key":"logfire.msg","value":{"stringValue":"support_agent run"}},{"key":"gen_ai.agent.name","value":{"stringValue":"support_agent"}},{"key":"model_name","value":{"stringValue":"gpt-4o"}},{"key":"pydantic_ai.all_messages","value":{"stringValue":"[{\\"role\\": \\"user\\", \\"parts\\": [{\\"type\\": \\"text\\", \\"content\\": \\"Refund order 7\\"}]}, {\\"role\\": \\"assistant\\", \\"parts\\": [{\\"type\\": \\"text\\", \\"content\\": \\"Refunded.\\"}]}]"}},{"key":"final_result","value":{"stringValue":"Refunded."}}],"endTimeUnixNano":"1789825419533735000","flags":256,"kind":1,"name":"agent run","spanId":"899c6bd515a6024a","startTimeUnixNano":"1789825419533674000","status":{},"traceId":"37945c0a9a4c5791671328c1c6accb4f"}]}]}]}',
	),
};
