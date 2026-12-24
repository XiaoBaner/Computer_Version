// Pure validation for /contracts/events.v1.json before v4 enters live mode.
// The event name is "turn.state" (with a dot); `types.turn_state` is only a type alias.
export const REQUIRED_EVENTS = Object.freeze([
  'session.ready', 'turn.state', 'reply.delta', 'reply.text', 'reply.audio',
  'input.text', 'turn.cancel', 'reply.playback', 'transcript', 'session.error',
]);

export function validateContractCatalog(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: '事件契约不是 JSON 对象' };
  }
  if (data.version !== 1) return { ok: false, error: '事件契约版本不受支持（需要 version=1）' };
  if (!data.events || typeof data.events !== 'object' || Array.isArray(data.events)) {
    return { ok: false, error: '事件契约缺少 events 定义' };
  }
  if (!data.types || typeof data.types !== 'object' || Array.isArray(data.types)) {
    return { ok: false, error: '事件契约缺少 types 定义' };
  }
  for (const name of REQUIRED_EVENTS) {
    const event = data.events[name];
    if (!event || typeof event !== 'object' || !Array.isArray(event.from)
        || !event.required || typeof event.required !== 'object') {
      return { ok: false, error: '事件契约缺少 ' + name + ' 定义' };
    }
  }
  return { ok: true, error: '' };
}

function validateValue(value, typeName, catalog, depth = 0) {
  if (depth > 12) return "类型嵌套过深";
  const def = catalog?.types?.[typeName];
  if (!def || typeof def !== "object") return "未知类型 " + typeName;
  if (value === null) {
    if (def.nullable === true) return "";
    return typeName + " 不能为 null";
  }
  if ("const" in def && value !== def.const) return typeName + " 与契约常量不符";
  if (Array.isArray(def.enum) && !def.enum.includes(value)) return typeName + " 不在契约枚举内";
  if (def.type === "string") {
    if (typeof value !== "string") return typeName + " 应为字符串";
    if (def.minLength != null && value.length < def.minLength) return typeName + " 过短";
    if (def.maxLength != null && value.length > def.maxLength) return typeName + " 过长";
  } else if (def.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return typeName + " 应为整数";
    if (def.minimum != null && value < def.minimum) return typeName + " 低于下限";
    if (def.maximum != null && value > def.maximum) return typeName + " 超过上限";
  } else if (def.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return typeName + " 应为有限数字";
    if (def.minimum != null && value < def.minimum) return typeName + " 低于下限";
    if (def.maximum != null && value > def.maximum) return typeName + " 超过上限";
  } else if (def.type === "boolean") {
    if (typeof value !== "boolean") return typeName + " 应为布尔值";
  } else if (def.type === "array") {
    if (!Array.isArray(value)) return typeName + " 应为数组";
    if (def.minItems != null && value.length < def.minItems) return typeName + " 项数不足";
    if (def.maxItems != null && value.length > def.maxItems) return typeName + " 超过最大项数";
    for (let index = 0; index < value.length; index += 1) {
      const itemDef = def.items;
      let error = "";
      if (typeof itemDef === "string") {
        error = validateValue(value[index], itemDef, catalog, depth + 1);
      } else if (itemDef && typeof itemDef === "object") {
        if (itemDef.required || itemDef.optional) {
          error = validateObject(value[index], itemDef, catalog, depth + 1);
        } else {
          // 契约里也有直接内联字段映射（如 labels 的 {label_id, score}）。
          error = validateInlineShape(value[index], itemDef, catalog, depth + 1);
        }
      }
      if (error) return typeName + "[" + index + "] " + error;
    }
  } else if (def.type === "object" || def.required || def.optional) {
    return validateObject(value, def, catalog, depth + 1);
  } else if (def.contentEncoding === "base64") {
    if (typeof value !== "string") return typeName + " 应为字符串";
  }
  return "";
}

function validateInlineShape(value, shape, catalog, depth) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "应为对象";
  for (const key of Object.keys(shape)) {
    if (value[key] === undefined) return "缺少字段 " + key;
    const error = validateValue(value[key], shape[key], catalog, depth + 1);
    if (error) return key + ": " + error;
  }
  for (const key of Object.keys(value)) {
    if (!(key in shape)) return "未声明字段 " + key;
  }
  return "";
}

function validateObject(value, shape, catalog, depth) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "应为对象";
  const required = shape.required || {};
  const optional = shape.optional || {};
  for (const key of Object.keys(required)) {
    if (value[key] === undefined) return "缺少字段 " + key;
    const error = validateValue(value[key], required[key], catalog, depth + 1);
    if (error) return key + ": " + error;
  }
  for (const key of Object.keys(value)) {
    if (key in required || key in optional) {
      if (key in optional && !(key in required)) {
        const error = validateValue(value[key], optional[key], catalog, depth + 1);
        if (error) return key + ": " + error;
      }
      continue;
    }
    return "未声明字段 " + key;
  }
  return "";
}

// 通用契约校验：验证事件名、方向、必填/可选字段、未声明字段及字段类型。
export function validateMessage(message, catalog, { section = "events", direction = null } = {}) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return { ok: false, error: "消息不是对象" };
  }
  const defs = catalog?.[section];
  if (!defs || typeof defs !== "object" || Array.isArray(defs)) return { ok: false, error: "契约缺少 " + section };
  const def = defs[message.type];
  if (!def || typeof def !== "object") return { ok: false, error: "未声明消息类型 " + message.type };
  if (direction && !(Array.isArray(def.from) && def.from.includes(direction))) {
    return { ok: false, error: "方向不允许 " + message.type };
  }
  const common = catalog.common || {};
  for (const key of Object.keys(common)) {
    if (message[key] === undefined) return { ok: false, error: "缺少公共字段 " + key };
    const error = validateValue(message[key], common[key], catalog, 0);
    if (error) return { ok: false, error: key + ": " + error };
  }
  const required = def.required || {};
  const optional = def.optional || {};
  for (const key of Object.keys(required)) {
    if (message[key] === undefined) return { ok: false, error: "缺少字段 " + key };
    const error = validateValue(message[key], required[key], catalog, 0);
    if (error) return { ok: false, error: key + ": " + error };
  }
  for (const key of Object.keys(message)) {
    if (key in common || key in required) continue;
    if (key in optional) {
      const error = validateValue(message[key], optional[key], catalog, 0);
      if (error) return { ok: false, error: key + ": " + error };
      continue;
    }
    return { ok: false, error: "未声明字段 " + key };
  }
  return { ok: true, error: "" };
}

export const validateEventMessage = (message, catalog, direction = null) =>
  validateMessage(message, catalog, { section: "events", direction });
