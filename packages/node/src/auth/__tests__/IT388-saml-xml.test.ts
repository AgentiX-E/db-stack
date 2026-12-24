/**
 * IT-388 — strict SAML XML helper edge cases.
 *
 * These helpers are the first gate every SAML Response and metadata document
 * crosses. The tests exercise them directly with hostile and boundary inputs
 * that no well-formed profile can otherwise reach.
 */

import { describe, expect, it } from 'vitest';

import { deepFreeze } from '../freeze.js';
import {
  SamlXmlError,
  attributeOf,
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
  it('reads an absent attribute as the empty string on either DOM answer', () => {
    const absent = { getAttribute: () => null } as unknown as Element;
    const empty = { getAttribute: () => '' } as unknown as Element;
    const present = { getAttribute: () => 'value' } as unknown as Element;
    expect(attributeOf(absent, 'x')).toBe('');
    expect(attributeOf(empty, 'x')).toBe('');
    expect(attributeOf(present, 'x')).toBe('value');
  });

  it('decodes only canonical standard base64 and tolerates inner whitespace', () => {
    expect(decodeStrictBase64(null)).toBeNull();
    expect(decodeStrictBase64('')).toBeNull();
    expect(decodeStrictBase64('abc')).toBeNull();
    expect(decodeStrictBase64('@@@@')).toBeNull();
    expect(decodeStrictBase64('AR==')).toBeNull();
    expect(decodeStrictBase64('aGVs\nbG8=')?.toString('utf8')).toBe('hello');
    expect(decodeStrictBase64('aGVs\tbG8=')?.toString('utf8')).toBe('hello');
    expect(decodeStrictBase64('aGVs\rbG8=')?.toString('utf8')).toBe('hello');
    expect(decodeStrictBase64('aGVs bG8=')?.toString('utf8')).toBe('hello');
    expect(decodeStrictBase64('   ')).toBeNull();
    expect(decodeStrictBase64('aGVsbG8=')?.toString('utf8')).toBe('hello');
  });

  it('accepts only strict UTC SAML instants', () => {
    expect(parseSamlInstant(undefined)).toBeNull();
    expect(parseSamlInstant(null)).toBeNull();
    expect(parseSamlInstant('2026-12-20T12:00:00+08:00')).toBeNull();
    expect(parseSamlInstant('2026-13-40T99:99:99Z')).toBeNull();
    expect(parseSamlInstant('2026-12-20T12:00:00.250Z')).toBe(Date.parse('2026-12-20T12:00:00.250Z'));
    expect(parseSamlInstant({ toString: () => '2026-12-20T12:00:00Z' } as unknown as string)).toBeNull();
  });

  it('distinguishes namespaces and ignores text and comment children', () => {
    const document = parseSamlXml('<a xmlns:x="urn:x"><!-- note --><b/><x:b/><b/><c><b/></c></a>');
    const root = document.documentElement;
    expect(elementChildren(root)).toHaveLength(4);
    expect(childrenNamed(root, 'b')).toHaveLength(3);
    expect(childrenNamed(root, 'b', 'urn:x')).toHaveLength(1);
    expect(childrenNamed(root, 'b', 'urn:missing')).toHaveLength(0);
    expect(onlyChildNamed(root, 'b')).toBeNull();
    expect(onlyChildNamed(root, 'c')).not.toBeNull();
    expect(descendantsNamed(root, 'b')).toHaveLength(4);
    expect(descendantsNamed(root, 'b', 'urn:x')).toHaveLength(1);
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

    const refusal = (input: unknown): SamlXmlError => {
      try {
        parseSamlXml(input as string);
      } catch (error) {
        expect(error).toBeInstanceOf(SamlXmlError);
        return error as SamlXmlError;
      }
      throw new Error('expected SamlXmlError');
    };
    expect(refusal('')).toMatchObject({
      problem: 'malformed',
      detail: 'XML document is empty',
      name: 'SamlXmlError',
    });
    expect(refusal(42)).toMatchObject({ problem: 'malformed', detail: 'XML document is empty' });
    expect(refusal('   \n\t')).toMatchObject({ problem: 'malformed', detail: 'XML document is empty' });
    expect(refusal('<!DOCTYPE x><a/>')).toMatchObject({
      problem: 'unsafe',
      detail: 'XML contains a document type or entity declaration',
    });
    expect(refusal('<!ENTITY x "y"><a/>')).toMatchObject({
      problem: 'unsafe',
      detail: 'XML contains a document type or entity declaration',
    });
    expect(refusal('<')).toMatchObject({ problem: 'malformed', detail: 'XML is not well formed' });
    expect(refusal('<a')).toMatchObject({ problem: 'malformed', detail: 'XML is not well formed' });
  });
});

describe('deepFreeze', () => {
  it('freezes nested objects and arrays, and returns primitives and null untouched', () => {
    const symbol = Symbol('extra');
    const inner = { list: [1, 2], nothing: null };
    const root = { inner, [symbol]: { nested: true } };
    const frozen = deepFreeze(root);
    expect(frozen).toBe(root);
    expect(Object.isFrozen(root)).toBe(true);
    expect(Object.isFrozen(inner)).toBe(true);
    expect(Object.isFrozen(inner.list)).toBe(true);
    expect(Object.isFrozen(root[symbol])).toBe(true);
    expect(deepFreeze(null)).toBeNull();
    expect(deepFreeze(7)).toBe(7);
    expect(deepFreeze('text')).toBe('text');
  });
});
