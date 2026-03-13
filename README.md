# ExtensionAI Internal Assistant

Internal VS Code extension that calls Copilot chat models with a strict JSON contract, optional workspace grounding, and a registered `languageModelTool` for internal search.

## Command

- `ExtensionAI: Ask Internal Assistant` (`extensionai.askInternalAssistant`)
- `ExtensionAI: Start Local API Server` (`extensionai.startApiServer`)
- `ExtensionAI: Stop Local API Server` (`extensionai.stopApiServer`)

## Guarantees

- Sends a strict JSON system prompt in the first message.
- Cleans accidental markdown fences before `JSON.parse`.
- Normalizes response shape to:

```json
{
  "answer": "string",
  "confidence": 0.0,
  "internal_refs": ["string"],
  "status": "success | error"
}
```

## Tool

Contributed tool: `extensionai_internal_search`

The tool searches workspace files and returns concise excerpts for model grounding.

## Local API (for Node.js app)

The extension can run a localhost HTTP API bridge:

- `GET /health` → `{ "status": "ok" }`
- `GET /v1/models` → list of available models (default selector: `vendor=copilot`)
- `POST /v1/ask` with JSON body:

```json
{
  "question": "How do I use our internal auth?",
  "modelId": "optional-specific-model-id",
  "vendor": "optional-vendor",
  "family": "optional-family",
  "version": "optional-version"
}
```

Response is the same strict JSON shape used by the command.

### Settings

- `extensionai.api.autoStart` (default: `true`)
- `extensionai.api.host` (default: `127.0.0.1`)
- `extensionai.api.port` (default: `8765`)
- `extensionai.api.token` (default: empty, optional bearer token)

### Node.js client example

```js
const response = await fetch('http://127.0.0.1:8765/v1/ask', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: 'Bearer YOUR_TOKEN_IF_CONFIGURED'
  },
  body: JSON.stringify({ question: 'How do I use internal auth?' })
});

const data = await response.json();
console.log(data);
```

### curl examples

```bash
curl -sS http://127.0.0.1:8765/v1/models | jq .
curl -sS 'http://127.0.0.1:8765/v1/models?vendor=copilot' | jq .
curl -sS http://127.0.0.1:8765/v1/ask \
  -H 'Content-Type: application/json' \
  -d '{"question":"How do I use internal auth?","modelId":"copilot-gpt-5"}' | jq .
```
