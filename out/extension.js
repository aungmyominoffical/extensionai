"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const http = __importStar(require("node:http"));
const TOOL_NAME = 'extensionai_internal_search';
const TEXT_FILE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs,json,md,txt,yml,yaml}';
const EXCLUDE_GLOB = '**/{node_modules,.git,out,dist,build,coverage}/**';
const MAX_GROUNDING_FILES = 3;
const MAX_GROUNDING_CHARS = 12000;
const MAX_TOOL_TURNS = 4;
const MAX_REQUEST_BYTES = 1_000_000;
function activate(context) {
    const outputChannel = vscode.window.createOutputChannel('ExtensionAI');
    context.subscriptions.push(outputChannel);
    const apiBridge = new LocalApiBridge(outputChannel);
    context.subscriptions.push(apiBridge);
    context.subscriptions.push(vscode.commands.registerCommand('extensionai.askInternalAssistant', async () => {
        const userInput = await vscode.window.showInputBox({
            prompt: 'Ask your internal assistant',
            placeHolder: 'How do I use our internal auth?'
        });
        if (!userInput?.trim()) {
            return;
        }
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'ExtensionAI: Requesting strict JSON response',
            cancellable: true
        }, async (_, token) => {
            const response = await askInternalAssistant(userInput.trim(), outputChannel, token);
            outputChannel.appendLine(`[${new Date().toISOString()}]`);
            outputChannel.appendLine(JSON.stringify(response, null, 2));
            outputChannel.appendLine('');
            if (response.status === 'success') {
                const choice = await vscode.window.showInformationMessage('ExtensionAI response is ready.', 'Open Output');
                if (choice === 'Open Output') {
                    outputChannel.show(true);
                }
            }
            else {
                const message = response.error || response.answer || 'ExtensionAI returned an error payload.';
                const choice = await vscode.window.showWarningMessage(message, 'Open Output');
                if (choice === 'Open Output') {
                    outputChannel.show(true);
                }
            }
        });
    }));
    context.subscriptions.push(vscode.commands.registerCommand('extensionai.startApiServer', async () => {
        try {
            const endpoint = await apiBridge.start();
            const choice = await vscode.window.showInformationMessage(`ExtensionAI API server running at http://${endpoint.host}:${endpoint.port}`, 'Open Output');
            if (choice === 'Open Output') {
                outputChannel.show(true);
            }
        }
        catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown API server error';
            await vscode.window.showErrorMessage(`Failed to start ExtensionAI API server: ${message}`);
        }
    }));
    context.subscriptions.push(vscode.commands.registerCommand('extensionai.stopApiServer', async () => {
        await apiBridge.stop();
        await vscode.window.showInformationMessage('ExtensionAI API server stopped.');
    }));
    context.subscriptions.push(vscode.lm.registerTool(TOOL_NAME, new InternalSearchTool()));
    const autoStart = vscode.workspace.getConfiguration('extensionai').get('api.autoStart', true);
    if (autoStart) {
        void apiBridge.start().catch((error) => {
            const message = error instanceof Error ? error.message : 'Unknown API server error';
            outputChannel.appendLine(`Failed to auto-start API server: ${message}`);
        });
    }
}
function deactivate() {
    // no-op
}
async function askInternalAssistant(question, outputChannel, token, modelSelection) {
    const selector = buildModelSelector(modelSelection);
    const [model] = await vscode.lm.selectChatModels(selector);
    if (!model) {
        return toError(`No chat model is available for selector: ${JSON.stringify(selector)}`);
    }
    outputChannel.appendLine(`Using model: ${model.id} (vendor=${model.vendor}, family=${model.family}, version=${model.version})`);
    const companyName = String(vscode.workspace.getConfiguration('extensionai').get('companyName') ?? 'Your Company Name');
    const grounding = await buildGroundingBundle(question, token);
    const toolList = getToolDescriptors([TOOL_NAME]);
    const messages = [
        vscode.LanguageModelChatMessage.User(buildStrictJsonSystemPrompt(companyName)),
        vscode.LanguageModelChatMessage.User(buildGroundedQuestion(question, grounding.promptBlock))
    ];
    let rawText = '';
    try {
        rawText = await runModelRequestLoop(model, messages, toolList, token);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown language model error';
        return toError(message, grounding.references);
    }
    outputChannel.appendLine('Raw model output:');
    outputChannel.appendLine(rawText);
    outputChannel.appendLine('');
    const parsed = parseStrictJson(rawText, grounding.references);
    if (parsed.status === 'success' && parsed.internal_refs.length === 0 && grounding.references.length > 0) {
        parsed.internal_refs = grounding.references;
    }
    return parsed;
}
async function runModelRequestLoop(model, messages, tools, token) {
    const workingMessages = [...messages];
    for (let turn = 0; turn < MAX_TOOL_TURNS; turn += 1) {
        const response = await model.sendRequest(workingMessages, { tools }, token);
        const assistantParts = [];
        const toolCalls = [];
        let textOutput = '';
        for await (const part of response.stream) {
            if (part instanceof vscode.LanguageModelTextPart) {
                assistantParts.push(part);
                textOutput += part.value;
            }
            else if (part instanceof vscode.LanguageModelToolCallPart) {
                assistantParts.push(part);
                toolCalls.push(part);
            }
        }
        if (toolCalls.length === 0) {
            return textOutput;
        }
        if (assistantParts.length > 0) {
            workingMessages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));
        }
        const toolResultParts = [];
        for (const call of toolCalls) {
            const result = await vscode.lm.invokeTool(call.name, { input: call.input, toolInvocationToken: undefined }, token);
            toolResultParts.push(new vscode.LanguageModelToolResultPart(call.callId, result.content));
        }
        if (toolResultParts.length > 0) {
            workingMessages.push(vscode.LanguageModelChatMessage.User(toolResultParts));
        }
    }
    throw new Error(`Language model requested more than ${MAX_TOOL_TURNS} tool turns.`);
}
function parseStrictJson(rawText, fallbackRefs) {
    const sanitized = sanitizeModelJson(rawText);
    try {
        const parsed = JSON.parse(sanitized);
        const answer = typeof parsed.answer === 'string' ? parsed.answer : '';
        const confidence = clampConfidence(parsed.confidence);
        const internalRefs = Array.isArray(parsed.internal_refs)
            ? parsed.internal_refs.filter((item) => typeof item === 'string')
            : [];
        const hasErrorKey = typeof parsed.error === 'string';
        const statusFromModel = parsed.status === 'success' || parsed.status === 'error' ? parsed.status : undefined;
        const status = statusFromModel ?? (hasErrorKey ? 'error' : 'success');
        return {
            answer,
            confidence,
            internal_refs: internalRefs.length > 0 ? internalRefs : fallbackRefs,
            status,
            error: hasErrorKey ? String(parsed.error) : undefined
        };
    }
    catch (error) {
        const message = error instanceof Error ? error.message : 'JSON parse failure';
        return {
            answer: '',
            confidence: 0,
            internal_refs: fallbackRefs,
            status: 'error',
            error: `Model did not return valid JSON: ${message}`
        };
    }
}
function sanitizeModelJson(rawText) {
    const withoutFences = rawText.replace(/```json|```/gi, '').trim();
    const firstBrace = withoutFences.indexOf('{');
    const lastBrace = withoutFences.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace <= firstBrace) {
        return withoutFences;
    }
    return withoutFences.slice(firstBrace, lastBrace + 1).trim();
}
function buildStrictJsonSystemPrompt(companyName) {
    return `You are a strictly programmatic internal assistant for ${companyName}.

CRITICAL CONSTRAINTS:
Respond ONLY with a valid JSON object.
Do NOT include Markdown formatting (no \`\`\`json blocks).
Do NOT include any conversational text before or after the JSON.
If you cannot answer the question, return a JSON object with an "error" key.

JSON SCHEMA:
Your response must follow this structure:
{
  "answer": "string (the main response)",
  "confidence": "number (0-1)",
  "internal_refs": ["string (list of internal docs cited)"],
  "status": "success | error"
}`;
}
function buildGroundedQuestion(question, promptBlock) {
    return [
        `Question from user: ${question}`,
        '',
        'Grounding context from local workspace files:',
        promptBlock,
        '',
        'Return ONLY a raw JSON object matching the schema from the previous message.'
    ].join('\n');
}
function buildModelSelector(modelSelection) {
    const selector = {};
    const id = normalizeOptionalString(modelSelection?.id);
    const vendor = normalizeOptionalString(modelSelection?.vendor);
    const family = normalizeOptionalString(modelSelection?.family);
    const version = normalizeOptionalString(modelSelection?.version);
    if (id) {
        selector.id = id;
    }
    if (vendor) {
        selector.vendor = vendor;
    }
    if (family) {
        selector.family = family;
    }
    if (version) {
        selector.version = version;
    }
    if (!selector.id && !selector.vendor && !selector.family && !selector.version) {
        selector.vendor = 'copilot';
    }
    return selector;
}
async function buildGroundingBundle(question, token) {
    const queryTokens = tokenize(question);
    const uris = await vscode.workspace.findFiles(TEXT_FILE_GLOB, EXCLUDE_GLOB, 200);
    if (uris.length === 0) {
        return { promptBlock: 'No local files are available for grounding.', references: [] };
    }
    const scored = uris
        .map((uri) => ({ uri, score: scorePath(vscode.workspace.asRelativePath(uri, false), queryTokens) }))
        .sort((left, right) => right.score - left.score);
    const selected = scored.filter((item) => item.score > 0).slice(0, MAX_GROUNDING_FILES);
    if (selected.length === 0) {
        selected.push(...scored.slice(0, Math.min(MAX_GROUNDING_FILES, scored.length)));
    }
    const promptChunks = [];
    const references = [];
    let remainingChars = MAX_GROUNDING_CHARS;
    for (const item of selected) {
        if (token.isCancellationRequested || remainingChars <= 0) {
            break;
        }
        const relativePath = vscode.workspace.asRelativePath(item.uri, false);
        const text = await readFileAsText(item.uri);
        if (!text.trim()) {
            continue;
        }
        const excerpt = text.slice(0, Math.min(4000, remainingChars));
        references.push(relativePath);
        promptChunks.push(`FILE: ${relativePath}\n${excerpt}`);
        remainingChars -= excerpt.length;
    }
    if (promptChunks.length === 0) {
        return { promptBlock: 'No readable file content was found for grounding.', references: [] };
    }
    return {
        promptBlock: promptChunks.join('\n\n---\n\n'),
        references
    };
}
function getToolDescriptors(toolNames) {
    const requested = new Set(toolNames);
    const available = vscode.lm.tools.filter((tool) => requested.has(tool.name));
    return available.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema
    }));
}
class InternalSearchTool {
    prepareInvocation(options) {
        const query = typeof options.input?.query === 'string' ? options.input.query : '';
        return {
            invocationMessage: `Searching workspace for "${query}"`
        };
    }
    async invoke(options, token) {
        const query = String(options.input?.query ?? '').trim();
        const maxResults = clampMaxResults(options.input?.maxResults);
        if (!query) {
            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(JSON.stringify({ error: 'Missing required "query" input for internal_search.' }))
            ]);
        }
        const matches = await searchWorkspace(query, maxResults, token);
        const payload = {
            query,
            matches
        };
        return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(payload, null, 2))]);
    }
}
async function searchWorkspace(query, maxResults, token) {
    const tokens = tokenize(query);
    const uris = await vscode.workspace.findFiles(TEXT_FILE_GLOB, EXCLUDE_GLOB, 150);
    const hits = [];
    for (const uri of uris) {
        if (token.isCancellationRequested) {
            break;
        }
        const path = vscode.workspace.asRelativePath(uri, false);
        let score = scorePath(path, tokens);
        const content = await readFileAsText(uri);
        if (!content.trim()) {
            continue;
        }
        const lowerContent = content.toLowerCase();
        for (const tokenValue of tokens) {
            if (lowerContent.includes(tokenValue)) {
                score += 2;
            }
        }
        if (score <= 0) {
            continue;
        }
        hits.push({
            path,
            score,
            excerpt: buildExcerpt(content, tokens)
        });
    }
    return hits.sort((left, right) => right.score - left.score).slice(0, maxResults);
}
function buildExcerpt(content, tokens) {
    const normalized = content.replace(/\s+/g, ' ').trim();
    if (!normalized) {
        return '';
    }
    const contentLower = normalized.toLowerCase();
    let index = -1;
    for (const token of tokens) {
        const match = contentLower.indexOf(token);
        if (match !== -1 && (index === -1 || match < index)) {
            index = match;
        }
    }
    if (index === -1) {
        return normalized.slice(0, 280);
    }
    const start = Math.max(0, index - 80);
    const end = Math.min(normalized.length, start + 320);
    return normalized.slice(start, end);
}
async function readFileAsText(uri) {
    try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        return Buffer.from(bytes).toString('utf8');
    }
    catch {
        return '';
    }
}
function scorePath(path, tokens) {
    const lowerPath = path.toLowerCase();
    let score = 0;
    for (const token of tokens) {
        if (lowerPath.includes(token)) {
            score += 3;
        }
    }
    return score;
}
function tokenize(value) {
    const stopWords = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'how', 'our', 'use']);
    return Array.from(new Set(value
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 3 && !stopWords.has(token))));
}
function clampConfidence(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) {
        return 0;
    }
    return Math.max(0, Math.min(1, value));
}
function clampMaxResults(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) {
        return 5;
    }
    return Math.max(1, Math.min(20, Math.trunc(value)));
}
function normalizeOptionalString(value) {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
class LocalApiBridge {
    outputChannel;
    server;
    endpoint;
    constructor(outputChannel) {
        this.outputChannel = outputChannel;
    }
    async start() {
        if (this.server && this.endpoint) {
            return this.endpoint;
        }
        const config = readApiConfig();
        const server = http.createServer((request, response) => {
            void this.handleRequest(request, response);
        });
        await new Promise((resolve, reject) => {
            const onError = (error) => {
                server.removeListener('listening', onListening);
                reject(error);
            };
            const onListening = () => {
                server.removeListener('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(config.port, config.host);
        });
        server.on('error', (error) => {
            const message = error instanceof Error ? error.message : 'Unknown server error';
            this.outputChannel.appendLine(`API server error: ${message}`);
        });
        this.server = server;
        this.endpoint = { host: config.host, port: config.port };
        this.outputChannel.appendLine(`ExtensionAI API server started at http://${this.endpoint.host}:${this.endpoint.port}`);
        return this.endpoint;
    }
    async stop() {
        if (!this.server) {
            return;
        }
        const server = this.server;
        const endpoint = this.endpoint;
        this.server = undefined;
        this.endpoint = undefined;
        await new Promise((resolve, reject) => {
            server.close((error) => {
                if (error) {
                    reject(error);
                    return;
                }
                resolve();
            });
        });
        if (endpoint) {
            this.outputChannel.appendLine(`ExtensionAI API server stopped at http://${endpoint.host}:${endpoint.port}`);
        }
    }
    dispose() {
        void this.stop();
    }
    async handleRequest(request, response) {
        const method = request.method ?? 'GET';
        const pathname = getPathname(request.url);
        if (method === 'GET' && pathname === '/health') {
            this.writeJson(response, 200, { status: 'ok' });
            return;
        }
        const config = readApiConfig();
        if (pathname.startsWith('/v1/') && config.token && !this.hasValidAuth(request, config.token)) {
            this.writeJson(response, 401, {
                status: 'error',
                error: 'Unauthorized. Provide Authorization: Bearer <token>.'
            });
            return;
        }
        if (method === 'GET' && pathname === '/v1/models') {
            await this.handleModelsRequest(request, response);
            return;
        }
        if (method !== 'POST' || pathname !== '/v1/ask') {
            this.writeJson(response, 404, {
                status: 'error',
                error: 'Not found. Use GET /health, GET /v1/models, or POST /v1/ask.'
            });
            return;
        }
        let payloadText = '';
        try {
            payloadText = await this.readBody(request, MAX_REQUEST_BYTES);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to read request body';
            this.writeJson(response, 400, { status: 'error', error: message });
            return;
        }
        let payload;
        try {
            payload = JSON.parse(payloadText);
        }
        catch {
            this.writeJson(response, 400, { status: 'error', error: 'Body must be valid JSON.' });
            return;
        }
        const question = String(payload.question ?? '').trim();
        if (!question) {
            this.writeJson(response, 400, { status: 'error', error: 'Missing required field: question (string).' });
            return;
        }
        const modelSelection = {
            id: normalizeOptionalString(payload.modelId),
            vendor: normalizeOptionalString(payload.vendor),
            family: normalizeOptionalString(payload.family),
            version: normalizeOptionalString(payload.version)
        };
        const tokenSource = new vscode.CancellationTokenSource();
        try {
            const result = await askInternalAssistant(question, this.outputChannel, tokenSource.token, modelSelection);
            this.writeJson(response, 200, result);
        }
        finally {
            tokenSource.dispose();
        }
    }
    async handleModelsRequest(request, response) {
        const url = parseRequestUrl(request.url);
        const selector = buildModelSelector({
            id: normalizeOptionalString(url.searchParams.get('id')),
            vendor: normalizeOptionalString(url.searchParams.get('vendor')),
            family: normalizeOptionalString(url.searchParams.get('family')),
            version: normalizeOptionalString(url.searchParams.get('version'))
        });
        try {
            const models = await vscode.lm.selectChatModels(selector);
            this.writeJson(response, 200, {
                selector,
                count: models.length,
                models: models.map((model) => ({
                    id: model.id,
                    name: model.name,
                    vendor: model.vendor,
                    family: model.family,
                    version: model.version,
                    maxInputTokens: model.maxInputTokens
                }))
            });
        }
        catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to list chat models';
            this.writeJson(response, 500, {
                status: 'error',
                error: message
            });
        }
    }
    writeJson(response, statusCode, body) {
        const text = JSON.stringify(body);
        response.statusCode = statusCode;
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Content-Length', Buffer.byteLength(text));
        response.end(text);
    }
    hasValidAuth(request, token) {
        const headerValue = request.headers.authorization;
        if (!headerValue) {
            return false;
        }
        const expected = `Bearer ${token}`;
        if (Array.isArray(headerValue)) {
            return headerValue.includes(expected);
        }
        return headerValue === expected;
    }
    async readBody(request, maxBytes) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let totalBytes = 0;
            request.on('data', (chunk) => {
                const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                totalBytes += bytes.length;
                if (totalBytes > maxBytes) {
                    reject(new Error(`Request body exceeds ${maxBytes} bytes.`));
                    request.destroy();
                    return;
                }
                chunks.push(bytes);
            });
            request.on('end', () => {
                resolve(Buffer.concat(chunks).toString('utf8'));
            });
            request.on('error', (error) => {
                reject(error);
            });
        });
    }
}
function getPathname(rawUrl) {
    return parseRequestUrl(rawUrl).pathname;
}
function parseRequestUrl(rawUrl) {
    if (!rawUrl) {
        return new URL('/', 'http://localhost');
    }
    try {
        return new URL(rawUrl, 'http://localhost');
    }
    catch {
        return new URL('/', 'http://localhost');
    }
}
function readApiConfig() {
    const config = vscode.workspace.getConfiguration('extensionai');
    const host = String(config.get('api.host') ?? '127.0.0.1').trim() || '127.0.0.1';
    const port = clampPort(config.get('api.port'));
    const token = String(config.get('api.token') ?? '').trim();
    return { host, port, token };
}
function clampPort(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) {
        return 8765;
    }
    return Math.max(1, Math.min(65535, Math.trunc(value)));
}
function toError(message, refs = []) {
    return {
        answer: '',
        confidence: 0,
        internal_refs: refs,
        status: 'error',
        error: message
    };
}
//# sourceMappingURL=extension.js.map