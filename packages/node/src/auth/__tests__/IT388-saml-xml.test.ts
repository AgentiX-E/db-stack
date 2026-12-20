/**
 * IT-388 — strict SAML XML helper edge cases.
 *
 * These helpers are the first gate every SAML Response and metadata document
 * crosses. The tests exercise them directly with hostile and boundary inputs
 * that no well-formed profile can otherwise reach.
 */

import { describe, expect, it } from 'vitest';

import {
  SamlXmlError,
  childrenNamed,
  decodeStrictBase64,
  descendantsNamed,
  elementChildren,
  elementText,
  onlyChildNamed,
  parseSamlInstant,
  parseSamlXml,
} from '../saml/SamlXml.js';

describe('SamlXml helpers', () => {
  it('decodes only canonical standard base64 and tolerates inner whitespace', () => {
    expect(decodeStrictBase64(null)).toBeNull();
    expect(decodeStrictBase64('')).toBeNull();
    expect(decodeStrictBase64('abc')).toBeNull();
    expect(decodeStrictBase64('@@@@')).toBeNull();
    expect(decodeStrictBase64('AR==')).toBeNull();
    expect(decodeStrictBase64('aGVs\nbG8=')?.toString('utf8')).toBe('hello');
    expect(decodeStrictBase64('aGVsbG8=')?.toString('utf8')).toBe('hello');
  });

  it('accepts only strict UTC SAML instants', () => {
    expect(parseSamlInstant(undefined)).toBeNull();
    expect(parseSamlInstant(null)).toBeNull();
    expect(parseSamlInstant('2026-12-20T12:00:00+08:00')).toBeNull();
    expect(parseSamlInstant('2026-13-40T99:99:99Z')).toBeNull();
    expect(parseSamlInstant('2026-12-20T12:00:00.250Z')).toBe(Date.parse('2026-12-20T12:00:00.250Z'));
  });

  it('parses well-formed XML and refuses empty, unsafe or malformed input', () => {
    const document = parseSamlXml('<a><b>  value  </b></a>');
    const root = document.documentElement;
    expect(elementChildren(root)).toHaveLength(1);
    expect(childrenNamed(root, 'b')).toHaveLength(1);
    expect(onlyChildNamed(root, 'b')).not.toBeNull();
    expect(onlyChildNamed(root, 'missing')).toBeNull();
    expect(childrenNamed(root, 'b', 'urn:missing')).toHaveLength(0);
    expect(descendantsNamed(root, 'b', 'urn:missing')).toHaveLength(0);
    expect(elementText(root)).toBe('value');

    expect(() => parseSamlXml('')).toThrowError(SamlXmlError);
    try {
      parseSamlXml('<!DOCTYPE x><a/>');
    } catch (error) {
      expect(error).toBeInstanceOf(SamlXmlError);
      expect((error as SamlXmlError).problem).toBe('unsafe');
      expect((error as SamlXmlError).name).toBe('SamlXmlError');
    }
    expect(() => parseSamlXml('<')).toThrowError(SamlXmlError);
    expect(() => parseSamlXml('<a')).toThrowError(SamlXmlError);
  });
});
