import type { JsonObject } from '../shared/types';
import { HttpError, readLimited } from './security';

export async function telegramCall(token: string, method: string, body: JsonObject | FormData = {}) {
  let response: Response;
  try { response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', ...(body instanceof FormData ? { body } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), redirect: 'manual', signal: AbortSignal.timeout(8000) }); } catch { throw new HttpError(502, 'Telegram could not be reached. Try again.'); }
  let value: { ok?: boolean; result?: unknown }; try { value = JSON.parse(new TextDecoder().decode(await readLimited(response, 128 * 1024))); } catch { throw new HttpError(502, 'Telegram returned an invalid response.'); }
  if (!response.ok || !value.ok) throw new HttpError(502, 'Telegram rejected this action. Check the bot token and bot permissions.');
  return value.result;
}
