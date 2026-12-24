/**
 * Internal XML helpers for the SAML 2.0 verifier and metadata reader.
 *
 * The helpers are deliberately small and structural: namespace-aware child
 * traversal, strict base64 decoding, a hard refusal of document type and entity
 * declarations before parsing, and fail-closed parse error collection. XMLDSig
 * verification itself is delegated to `xml-crypto`; nothing here trusts the
 * parsed tree until both a signature and the profile conditions have been
 * checked.
 */

import { DOMParser } from '@xmldom/xmldom';

/** Why an XML document was refused before any signature work. */
export type SamlXmlProblem = 'unsafe' | 'malformed';

/** A parse refusal that carries no document content. */
export class SamlXmlError extends Error {
  readonly problem: SamlXmlProblem;
  readonly detail: string;

  constructor(problem: SamlXmlProblem, detail: string) {
    super(detail);
    this.name = 'SamlXmlError';
    this.problem = problem;
    this.detail = detail;
  }
}

const DTD_MARKUP = /<!DOCTYPE|<!ENTITY/i;
const SAML_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * An element's attribute text. A DOM whose `getAttribute` reports an absent
 * attribute as null and one that reports it as the empty string answer the same
 * question; the profile treats both as "not stated".
 */
export function attributeOf(element: Element, name: string): string {
  return element.getAttribute(name) ?? '';
}

/** All direct element children of a node. */
export function elementChildren(parent: Element): Element[] {
  const found: Element[] = [];
  const nodes = parent.childNodes;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes.item(index);
    if (node.nodeType === 1) found.push(node as Element);
  }
  return found;
}

/** Direct element children filtered by local name and optional namespace. */
export function childrenNamed(parent: Element, localName: string, namespaceUri?: string): Element[] {
  return elementChildren(parent).filter(
    (child) => child.localName === localName && (namespaceUri === undefined || child.namespaceURI === namespaceUri),
  );
}

/** The single direct element child with this name, or null when absent or ambiguous. */
export function onlyChildNamed(parent: Element, localName: string, namespaceUri?: string): Element | null {
  const matches = childrenNamed(parent, localName, namespaceUri);
  return matches.length === 1 ? matches[0]! : null;
}

/** Every descendant element (excluding the root) matching a local name. */
export function descendantsNamed(root: Element, localName: string, namespaceUri?: string): Element[] {
  const matches: Element[] = [];
  const visit = (element: Element): void => {
    for (const child of elementChildren(element)) {
      if (child.localName === localName && (namespaceUri === undefined || child.namespaceURI === namespaceUri)) {
        matches.push(child);
      }
      visit(child);
    }
  };
  visit(root);
  return matches;
}

/** Trimmed text content of an element. */
export function elementText(element: Element): string {
  return (element.textContent as string).trim();
}

/**
 * Strict standard base64 decoding. Whitespace inside a wrapped document is
 * tolerated; anything outside the base64 alphabet, missing padding, or a
 * non-canonical encoding is refused.
 */
export function decodeStrictBase64(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[\t\n\r ]/g, '');
  if (normalized.length === 0) return null;
  // Re-encoding is the canonicality gate: non-alphabet bytes, bad padding and
  // non-canonical trailing bits all decode to something that re-encodes differently.
  const decoded = Buffer.from(normalized, 'base64');
  if (decoded.toString('base64') !== normalized) return null;
  return decoded;
}

/** Parse an ISO-8601 UTC SAML instant, returning epoch milliseconds or null. */
export function parseSamlInstant(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || !SAML_INSTANT.test(value)) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

/**
 * Parse a SAML XML document with a hard refusal of DTD and entity markup.
 *
 * The DTD check happens on the raw text before a parser sees it; the parser's
 * error handler turns every error or fatalError into a refusal, and warnings
 * are ignored because valid documents can produce recovery warnings.
 */
export function parseSamlXml(xml: string): Document {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    throw new SamlXmlError('malformed', 'XML document is empty');
  }
  if (DTD_MARKUP.test(xml)) {
    throw new SamlXmlError('unsafe', 'XML contains a document type or entity declaration');
  }
  const problems: string[] = [];
  const record = (message: unknown): void => {
    problems.push(String(message));
  };
  const parser = new DOMParser({
    errorHandler: {
      warning: () => undefined,
      error: record,
      fatalError: record,
    },
  });
  const document = parser.parseFromString(xml);
  if (problems.length > 0) {
    throw new SamlXmlError('malformed', 'XML is not well formed');
  }
  return document;
}
