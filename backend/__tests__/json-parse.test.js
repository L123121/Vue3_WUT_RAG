import { describe, expect, it } from 'vitest';

import { parseStoredJson, parseJsonArrayFromText } from '../src/utils/json-parse';

describe('parseStoredJson（读 KV 存储值）', () => {
  it('已是对象直接返回（部分 store 实现会反序列化）', () => {
    const obj = { a: 1 };
    expect(parseStoredJson(obj)).toBe(obj);
    const arr = [1, 2];
    expect(parseStoredJson(arr)).toBe(arr);
  });

  it('合法 JSON 字符串解析为值', () => {
    expect(parseStoredJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseStoredJson('[1,2]')).toEqual([1, 2]);
    expect(parseStoredJson('"text"')).toBe('text');
    expect(parseStoredJson('42')).toBe(42);
  });

  it('坏值降级为 null 而非抛错（一条脏数据不能打挂列表接口）', () => {
    expect(parseStoredJson('{bad json')).toBeNull();
    expect(parseStoredJson('')).toBeNull();
    expect(parseStoredJson(null)).toBeNull();
    expect(parseStoredJson(undefined)).toBeNull();
    expect(parseStoredJson(123)).toBeNull();
  });
});

describe('parseJsonArrayFromText（解析 LLM 输出）', () => {
  it('纯数组正常解析', () => {
    expect(parseJsonArrayFromText('[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(parseJsonArrayFromText('[]')).toEqual([]);
  });

  it('容忍模型在数组前后包裹解释文字与代码块', () => {
    expect(parseJsonArrayFromText('好的，结果如下：\n[{"a":1}]\n希望有帮助')).toEqual([{ a: 1 }]);
    expect(parseJsonArrayFromText('```json\n[1,2]\n```')).toEqual([1, 2]);
  });

  it('非数组一律 null（调用方仍需白名单校验元素）', () => {
    expect(parseJsonArrayFromText('{"a":1}')).toBeNull();
    expect(parseJsonArrayFromText('没有相关候选')).toBeNull();
    expect(parseJsonArrayFromText('')).toBeNull();
    expect(parseJsonArrayFromText(null)).toBeNull();
    expect(parseJsonArrayFromText(undefined)).toBeNull();
  });

  it('括号不成对或 JSON 非法时返回 null', () => {
    expect(parseJsonArrayFromText('只有 ] 没有开')).toBeNull();
    expect(parseJsonArrayFromText('][', )).toBeNull();
    expect(parseJsonArrayFromText('[{bad}]')).toBeNull();
  });
});
