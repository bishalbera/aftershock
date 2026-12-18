import { stripVTControlCharacters } from 'node:util';
import type { RunOutput } from '@future-agi/omega-core';

const credentials = new Map<string, string[]>([
  ['anthropic', ['ANTHROPIC_API_KEY']], ['claude', ['ANTHROPIC_API_KEY']],
  ['openai', ['OPENAI_API_KEY']],
  ['google', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']], ['gemini', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']],
]);

export function probeConfig(env: NodeJS.ProcessEnv) {
  const spec = env.OMEGA_MODEL?.trim() ?? '';
  const match = /^([a-z]+):([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/.exec(spec);
  if (!match || /^(sk-|AIza)/i.test(match[2])) {
    return { error: 'Set OMEGA_MODEL to a provider:model identifier.' };
  }
  const [, provider, model] = match;
  const names = credentials.get(provider);
  if (!names) return { error: 'Unsupported provider. Use Anthropic, OpenAI or Google Gemini.' };
  const apiKey = names.map(name => env[name]?.trim()).find(Boolean);
  if (!apiKey || /[^!-~]/.test(apiKey)) {
    return { provider, model, error: `Set a valid ${names.join(' or ')} credential.` };
  }
  if (model.includes(apiKey)) return { error: 'Invalid model identifier.' };
  return { provider, model, spec, apiKey };
}

// Limit physical requests as well as SDK turns. A provider-level fallback or
// redirect must not turn the probe into a second model request.
export function singleRequest(transport: typeof fetch, signal: AbortSignal) {
  let sent = false;
  let status: number | undefined;
  const request: typeof fetch = async (input, init) => {
    signal.throwIfAborted();
    if (sent) throw new Error('Probe request limit reached');
    sent = true;
    const response = await transport(input, {
      ...init,
      redirect: 'error',
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
    });
    status = response.status;
    return response;
  };
  return { request, get status() { return status; } };
}

export function failureReason(status: number | undefined, timedOut: boolean) {
  if (status === 401 || status === 403) return 'Provider denied access. Check the API key and model permissions.';
  if (timedOut) return 'Model request timed out.';
  if (status === 429) return 'Provider rate limit or quota exceeded.';
  if (status && status >= 400) return `Provider returned HTTP ${status}. Check the model and provider settings.`;
  return 'No complete model response. Check connectivity and model configuration.';
}

export function responseText(content: RunOutput['content'], apiKey: string) {
  const text = typeof content === 'string' ? content :
    content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
  return stripVTControlCharacters(text).replaceAll(apiKey, '[redacted]').trim();
}
