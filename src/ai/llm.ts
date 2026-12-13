import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { REPORT_JSON_SCHEMA } from './schema.js';

export interface Llm { model: string; investigate(system: string, user: string): Promise<unknown>; }

/** Single-shot, tool-forced structured output. The only "tool" is the report schema: nothing the model says is ever executed. */
export class AnthropicLlm implements Llm {
  model = config.aiModel;
  private client: Anthropic;
  constructor(apiKey = config.anthropicKey) { this.client = new Anthropic({ apiKey, timeout: 90_000, maxRetries: 1 }); }
  async investigate(system: string, user: string): Promise<unknown> {
    const res = await this.client.messages.create({
      model: this.model, max_tokens: 4096, system,
      tools: [{ name: 'submit_investigation_report', description: 'Submit the structured incident investigation report.', input_schema: REPORT_JSON_SCHEMA as any }],
      tool_choice: { type: 'tool', name: 'submit_investigation_report' },
      messages: [{ role: 'user', content: user }],
    });
    const block = res.content.find((b: any) => b.type === 'tool_use') as any;
    if (!block) throw new Error('model returned no structured report');
    return block.input;
  }
}

/** Strip JSON-Schema keywords some providers reject (additionalProperties, $schema). Validation is still done by our own backend validator. */
const simplify = (n: any): any => Array.isArray(n) ? n.map(simplify) : n && typeof n === 'object' ? Object.fromEntries(Object.entries(n).filter(([k]) => k !== 'additionalProperties' && k !== '$schema').map(([k, v]) => [k, simplify(v)])) : n;

/** Any OpenAI-compatible chat endpoint (Google Gemini, Groq, OpenRouter, ...). Same contract: one forced tool call, never executed; output is validated by the backend. */
export class OpenAiCompatLlm implements Llm {
  model: string;
  constructor(private apiKey = config.llmApiKey, private baseUrl = config.llmBaseUrl, model = config.llmModel) { this.model = model; }
  async investigate(system: string, user: string): Promise<unknown> {
    const url = this.baseUrl.replace(/\/$/, '') + '/chat/completions';
    const body = JSON.stringify({
      model: this.model, temperature: 0,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      tools: [{ type: 'function', function: { name: 'submit_investigation_report', description: 'Submit the structured incident investigation report.', parameters: simplify(REPORT_JSON_SCHEMA) } }],
      tool_choice: 'required',
    });
    // Retry transient provider overload (429/503) with backoff so a demo does not die on one blip.
    let res!: Response, text = '';
    for (let attempt = 0; attempt < 4; attempt++) {
      res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(60_000), headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` }, body });
      text = await res.text();
      if (res.ok || ![429, 500, 503].includes(res.status)) break;
      await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt));
    }
    if (!res.ok) throw new Error(`LLM provider error ${res.status}: ${text.slice(0, 300)}`);
    const msg = JSON.parse(text).choices?.[0]?.message;
    const args = msg?.tool_calls?.[0]?.function?.arguments;
    if (args) return typeof args === 'string' ? JSON.parse(args) : args;
    throw new Error('model returned no structured report');
  }
}
export const llmAvailable = () => !!config.anthropicKey || !!config.llmApiKey;

