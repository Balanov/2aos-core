import { HttpError, require } from './util.mjs';
import { requestJson } from './http.mjs';
import { validateSchema } from './schema.mjs';
import { pickBestModel, pickVisionModel } from './setup/models.mjs';

export class LocalModel {
  constructor(config) { this.config = config; this.resolved = null; }

  // Подбор модели на лету: если в рантайме есть модели — берём лучшую из подходящих,
  // даже если в конфиге стояло имя, которого на машине клиента нет.
  async resolve({ refresh = false } = {}) {
    if (this.resolved && !refresh) return this.resolved;
    const cfg = this.config.model;
    let models = [];
    let reason = null;
    try {
      if (cfg.kind === 'ollama') {
        const { data } = await requestJson(`${cfg.baseUrl}/api/tags`, { allowedEndpoints: this.config.allowedEndpoints, timeoutMs: 5000 });
        models = (data?.models || []).map((m) => m.name || m.model).filter(Boolean);
      } else {
        const { data } = await requestJson(`${cfg.baseUrl}/v1/models`, { allowedEndpoints: this.config.allowedEndpoints, timeoutMs: 5000 });
        models = (data?.data || []).map((m) => m.id).filter(Boolean);
      }
    } catch (error) {
      reason = error.message;
    }
    const text = models.includes(cfg.name) ? cfg.name : (pickBestModel(models) || null);
    const vision = cfg.visionName && models.includes(cfg.visionName) ? cfg.visionName : (pickVisionModel(models) || '');
    const enabled = cfg.enabled === true || (cfg.autoEnable !== false && !!text);
    this.resolved = { enabled, name: text, visionName: vision, models, reason };
    return this.resolved;
  }

  async health({ refresh = false } = {}) {
    const state = await this.resolve({ refresh });
    if (!state.enabled) return { enabled: false, available: false, reason: 'Model is disabled by configuration' };
    if (!state.models.length) {
      return { enabled: true, available: false, reason: state.reason || 'Локальный рантайм модели недоступен' };
    }
    return { enabled: true, available: !!state.name, models: state.models, name: state.name, visionName: state.visionName };
  }

  async complete({ system = '', prompt, schema, images = [], vision = false, temperature = 0.1 }) {
    const state = await this.resolve();
    require(state.enabled, 503, 'model_disabled', 'Локальная модель выключена');
    require(state.name, 503, 'model_unavailable', 'Локальная модель недоступна: ' + (state.reason || 'в рантайме нет моделей'));
    const model = vision ? (state.visionName || '') : state.name;
    require(!vision || model, 503, 'vision_model_missing', 'Зрительная локальная модель не настроена');
    let text;
    if (this.config.model.kind === 'ollama') {
      const body = { model, stream: false, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt, ...(images.length ? { images } : {}) }], options: { temperature }, ...(schema ? { format: schema } : {}) };
      const { data } = await requestJson(`${this.config.model.baseUrl}/api/chat`, { method: 'POST', body, allowedEndpoints: this.config.allowedEndpoints, timeoutMs: this.config.model.timeoutMs, maxBytes: 20_000_000 });
      text = data?.message?.content;
    } else {
      const content = images.length ? [{ type: 'text', text: prompt }, ...images.map((image) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }))] : prompt;
      const body = { model, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content }], temperature, ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'agent_result', strict: true, schema } } } : {}) };
      const { data } = await requestJson(`${this.config.model.baseUrl}/v1/chat/completions`, { method: 'POST', body, allowedEndpoints: this.config.allowedEndpoints, timeoutMs: this.config.model.timeoutMs, maxBytes: 20_000_000 });
      text = data?.choices?.[0]?.message?.content;
    }
    require(typeof text === 'string' && text.length > 0, 502, 'invalid_model_response', 'Local model returned empty content');
    if (!schema) return text;
    let result;
    try { result = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()); }
    catch { throw new HttpError(502, 'invalid_model_json', 'Local model did not return valid JSON'); }
    validateSchema(schema, result);
    return result;
  }
}
