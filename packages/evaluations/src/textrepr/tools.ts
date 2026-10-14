/**
 * A generation's `AVAILABLE TOOLS:` section: PostHog's tool formatter
 * (products/ai_observability/backend/text_repr/formatters/tool_formatter.py
 * at 019dfc5109). Each tool a signature, `read_file(path: string, lines?:
 * string)`, and its description's first sentence, whatever provider's
 * format it came in: OpenAI's `{type: "function", function: {...}}`,
 * Anthropic's `{name, description, input_schema}`, Gemini's
 * `functionDeclarations`, or a `{name: spec}` dict. A list longer than five
 * tools collapses to its count: a marker the trace view expands, or `[+]`
 * for a model.
 */

import { pythonGet, pythonOr, pythonTruthy } from "../messages.ts";
import { pythonJsonDumps, pythonStr } from "../python.ts";
import { DEFAULT_TOOLS_COLLAPSE_THRESHOLD } from "./constants.ts";
import type { Dict, FormatterOptions } from "./message.ts";
import { base64Utf8, pySlice } from "./pytext.ts";

const isDict = (value: unknown): value is Dict =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const holds = (dict: Dict, key: string): boolean =>
	Object.hasOwn(dict, key) && dict[key] !== undefined;

/** A tool reduced to what its signature needs, whatever format it came in. */
interface ToolDefinition {
	name: string;
	description: string;
	parameterSchema: unknown;
}

/** Every container unwrapped, so a Gemini bundle counts as its tools; what cannot render dropped. */
function flattenTools(toolsList: readonly unknown[]): Dict[] {
	const flattened: Dict[] = [];
	for (const tool of toolsList) {
		if (!isDict(tool)) continue;
		const declarations = pythonGet(tool, "functionDeclarations");
		for (const declaration of Array.isArray(declarations) ? declarations : [tool])
			if (isDict(declaration)) flattened.push(declaration);
	}
	return flattened;
}

/** A description, where it is text: SDKs record others. */
function readDescription(source: Dict): string {
	const description = pythonGet(source, "description", "N/A");
	return typeof description === "string" ? description : "N/A";
}

function readTool(tool: Dict): ToolDefinition {
	if (holds(tool, "function") && isDict(tool.function)) {
		const fn = tool.function;
		return {
			name: pythonStr(pythonGet(fn, "name", "unknown")),
			description: readDescription(fn),
			parameterSchema: pythonGet(fn, "parameters"),
		};
	}
	// Anthropic's `input_schema`, OpenAI's camel-cased `inputSchema`, Gemini's unwrapped `parameters`.
	if (holds(tool, "name"))
		return {
			name: pythonStr(tool.name),
			description: readDescription(tool),
			parameterSchema: pythonOr(
				pythonGet(tool, "input_schema"),
				pythonGet(tool, "inputSchema"),
				pythonGet(tool, "parameters"),
			),
		};
	return {
		name: pythonStr(pythonGet(tool, "type", "UNKNOWN")),
		description: pySlice(pythonJsonDumps(tool), 0, 100),
		parameterSchema: null,
	};
}

/** `name(param: type, optional?: type)`, from a JSON schema's `properties` and `required`. */
function formatSignature(name: string, schema: unknown): string {
	if (!isDict(schema) || !isDict(pythonGet(schema, "properties"))) return `${name}()`;
	const listed = pythonGet(schema, "required", []);
	const required = Array.isArray(listed) ? listed : [];
	const params: string[] = [];
	for (const [paramName, paramInfo] of Object.entries(schema.properties as Dict)) {
		if (!isDict(paramInfo)) continue;
		const paramType = pythonGet(paramInfo, "type", "any");
		const optional = required.includes(paramName) ? "" : "?";
		params.push(`${paramName}${optional}: ${pythonStr(paramType)}`);
	}
	return `${name}(${params.join(", ")})`;
}

/** A description's first line, to its first sentence, ending with a period. */
function formatDescription(description: string): string {
	const firstLine = description.split("\n")[0] ?? "";
	const firstSentence = firstLine.split(". ")[0] ?? "";
	return firstSentence.endsWith(".") ? firstSentence : `${firstSentence}.`;
}

function formatToolsList(tools: readonly Dict[]): string {
	const lines: string[] = [];
	for (const tool of tools) {
		const definition = readTool(tool);
		lines.push("", `  ${formatSignature(definition.name, definition.parameterSchema)}`);
		if (definition.description && definition.description !== "N/A")
			lines.push(`    ${formatDescription(definition.description)}`);
	}
	return lines.join("\n");
}

/** The tools section's lines; none for no tools. */
export function formatTools(aiTools: unknown, options?: FormatterOptions | null): string[] {
	const lines: string[] = [];
	if (!pythonTruthy(aiTools)) return lines;
	let toolsList: readonly unknown[];
	if (isDict(aiTools)) toolsList = Object.values(aiTools);
	else if (Array.isArray(aiTools)) toolsList = aiTools;
	else return lines;

	// The count decides the collapse, so containers are unwrapped first.
	const tools = flattenTools(toolsList);
	if (tools.length === 0) return lines;
	// `options.get(key, default)`: a key held answers, a null too.
	const includeMarkers = options?.include_markers === undefined ? true : options.include_markers;
	const collapseThreshold =
		options?.tools_collapse_threshold === undefined
			? DEFAULT_TOOLS_COLLAPSE_THRESHOLD
			: options.tools_collapse_threshold;

	lines.push("");
	if (tools.length > collapseThreshold) {
		const displayText = `AVAILABLE TOOLS: ${tools.length}`;
		if (pythonTruthy(includeMarkers)) {
			const fullContent = `${displayText}\n${formatToolsList(tools)}`;
			lines.push(`<<<TOOLS_EXPANDABLE|${displayText}|${base64Utf8(fullContent)}>>>`);
		} else lines.push(`[+] ${displayText}`);
		return lines;
	}
	lines.push(`AVAILABLE TOOLS: ${tools.length}`);
	lines.push(formatToolsList(tools));
	return lines;
}
