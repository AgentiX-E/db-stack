/**
 * Product SAML 2.0 surface: assertion verifier, IdP metadata sources and
 * cache, refusal taxonomy, claim aliases and the replay port.
 */

export type { SamlFailureCode, SamlResponseShape } from './SamlErrors.js';
export { SamlVerificationError } from './SamlErrors.js';
export type {
  HttpSamlMetadataSourceOptions,
  SamlMetadataCacheOptions,
  SamlMetadataDocument,
  SamlMetadataFetch,
  SamlMetadataSource,
  SamlSigningCertificate,
} from './SamlMetadata.js';
export {
  HttpSamlMetadataSource,
  SamlMetadataCache,
  StaticSamlMetadataSource,
  parseSamlMetadataXml,
} from './SamlMetadata.js';
export type {
  SamlReplayContext,
  SamlReplayHook,
  SamlReplayVerdict,
  SamlVerifyRequest,
  SamlVerifyResult,
  SamlVerifierOptions,
} from './SamlVerifier.js';
export { SAML_CLAIM_ALIASES, SAML_SIGNATURE_ALGORITHMS, SamlVerifier } from './SamlVerifier.js';
