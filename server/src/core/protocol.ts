/**
 * Protocole MiSide Relay v1 — commun au relais Node et au relais Cloudflare.
 * Toutes les trames sont du JSON texte sur une WebSocket TLS (wss://). Voir docs/PROTOCOLE.md.
 *
 *  serveur → client   {t:'challenge', v:1, nonce}
 *  client  → serveur  {t:'auth', kind:'main'|'eph'|'presence', pub, sig}
 *                       sig = ECDSA-P256(authMessage(host, kind, nonce))
 *  serveur → client   {t:'ready', id, kind}
 *
 *  {t:'send', to, env, store?, ref?}  → {t:'ack', ref, status:'accepted'}
 *       (toujours 'accepted' : le relais ne révèle pas si le destinataire est en ligne, ni si sa file est pleine)
 *  {t:'search', mode, textOnly?} / {t:'unsearch'}         (kind 'eph')
 *       → {t:'match', peer, mode, textOnly}
 *       → {t:'alone', bots, personas?}   (personne d'autre ne cherche ; la connexion reste dans la file)
 *  {t:'bot', persona, history, ref}       → {t:'bot-reply', ref, parts, end?}   (kind 'eph', personnages IA)
 *  {t:'presence', tokens:[hex…]}                          (kind 'presence' uniquement)
 *       → {t:'presence', token, online}
 *  {t:'avoid', target, ref?} → {t:'avoid-ok', ref, target}   (kind 'eph' ou 'main' : ne plus être
 *       apparié avec un inconnu rencontré récemment ; aussi déclenché par un signalement depuis 'eph')
 *  {t:'turn'}          → {t:'turn', iceServers, ttl}
 *  {t:'report', reported, reason, details?, evidence?, ref?} → {t:'report-ok', ref, id}
 *  {t:'got', qids:[…]} (accusé des messages hors ligne reçus)
 *  {t:'ping'}          → {t:'pong'}
 *  serveur → client   {t:'msg', from, env, queued?, qid?, ts?}
 *  serveur → client   {t:'err', code, ref?}
 */

export const PROTOCOL_VERSION = 1;
export const AUTH_CONTEXT = 'miside-relay-auth-v1';

export type ConnKind = 'main' | 'eph' | 'presence';
export const CONN_KINDS: readonly ConnKind[] = ['main', 'eph', 'presence'];
export type Mode = 'voice' | 'text' | 'video';
export const MODES: readonly Mode[] = ['voice', 'text', 'video'];

/** Texte signé par le client : lié au domaine du relais, au type de connexion et au nonce (usage unique). */
export const authMessage = (host: string, kind: ConnKind, nonce: string): string => `${AUTH_CONTEXT}\n${host.toLowerCase()}\n${kind}\n${nonce}`;

export const REPORT_REASONS = ['spam', 'harassment', 'sexual', 'minor', 'violence', 'hate', 'illegal', 'impersonation', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export interface Limits {
  /** Taille max d'une trame WebSocket entrante (octets). */
  maxFrameBytes: number;
  /** Taille max d'une enveloppe sérialisée (le client plafonne à 64 Kio + marge). */
  maxEnvelopeBytes: number;
  authTimeoutMs: number;
  /** Connexions simultanées max par IP (préfixe /64 en IPv6) — large à cause du CGNAT mobile. */
  maxConnsPerIp: number;
  maxConnsPerId: number;
  /** Nouvelles connexions par IP : débit (par s) et rafale. */
  connRatePerSec: number;
  connBurst: number;
  /** Trames par connexion : débit et rafale (les candidats ICE arrivent en rafale). */
  msgRatePerSec: number;
  msgBurst: number;
  /** Trames par IP, toutes connexions confondues. */
  ipMsgRatePerSec: number;
  ipMsgBurst: number;
  /** Échecs d'authentification tolérés par IP (rafale) puis 1 par minute. */
  authFailBurst: number;
  /** Infractions de débit avant coupure. */
  maxStrikes: number;
  searchRatePerSec: number;
  turnPerMinute: number;
  /** Identifiants TURN délivrés par IP (préfixe /64 en IPv6), toutes connexions confondues, par 10 min. */
  turnPerIpPer10Min: number;
  presencePerMinute: number;
  maxPresenceTokens: number;
  reportsPer10Min: number;
  reportsPerIpPerDay: number;
  maxReportDetails: number;
  maxEvidenceBytes: number;
  /** File hors ligne. */
  queueTtlMs: number;
  queueMaxPerRecipient: number;
  queueMaxBytesPerRecipient: number;
  queueMaxPerSenderPerDay: number;
  /** Enveloppes en attente max pour un même couple (expéditeur, destinataire). */
  queueMaxPerPair: number;
  /** Dépôts hors ligne par IP et par jour (nombre / octets) — rotation de clés sans effet. */
  queueMaxPerIpPerDay: number;
  queueMaxBytesPerIpPerDay: number;
  /** Plafond global de la file hors ligne (octets), tous destinataires confondus. */
  queueMaxTotalBytes: number;
  /**
   * Taille max d'une enveloppe MISE EN FILE (plus petite que maxEnvelopeBytes : seuls des DM et des
   * paquets de clés sont stockés ; le plus gros cas légitime mesuré ≈ 5 Kio — DM de 1000 caractères
   * à 3 octets UTF-8, chiffré Olm (message pré-clé), en base64, signé).
   */
  storedEnvelopeMaxBytes: number;
  queueBatch: number;
  /** Signalements conservés (ms). */
  reportTtlMs: number;
  /** Paires mémorisées par connexion éphémère (autorisées à se parler, jamais re-appariées). */
  maxPeersPerEph: number;
  maxQueueLength: number;
  /** Exclusion de mise en relation après signalement / blocage d'un inconnu (entre empreintes d'IP). */
  avoidTtlMs: number;
  /** Exclusions actives max par empreinte d'IP (les plus anciennes sautent). */
  avoidMaxPerIp: number;
  /** Délai après la fin d'une mise en relation pendant lequel on peut encore exclure ce pair. */
  avoidWindowMs: number;
  avoidPer10Min: number;
  /** Mémoire id → empreinte d'IP, pour pouvoir bannir l'IP d'un id signalé peu après (RAM uniquement). */
  recentIpTtlMs: number;
  maxBufferedBytes: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxFrameBytes: 96 * 1024,
  maxEnvelopeBytes: 80 * 1024,
  authTimeoutMs: 10_000,
  maxConnsPerIp: 64,
  maxConnsPerId: 4,
  connRatePerSec: 0.5,
  connBurst: 30,
  msgRatePerSec: 40,
  msgBurst: 120,
  ipMsgRatePerSec: 200,
  ipMsgBurst: 600,
  authFailBurst: 10,
  maxStrikes: 200,
  searchRatePerSec: 2,
  turnPerMinute: 10,
  turnPerIpPer10Min: 30,
  presencePerMinute: 12,
  maxPresenceTokens: 512,
  reportsPer10Min: 5,
  reportsPerIpPerDay: 30,
  maxReportDetails: 1000,
  maxEvidenceBytes: 32 * 1024,
  queueTtlMs: 30 * 24 * 3600 * 1000,
  queueMaxPerRecipient: 500,
  queueMaxBytesPerRecipient: 8 * 1024 * 1024,
  queueMaxPerSenderPerDay: 500,
  queueMaxPerPair: 50,
  queueMaxPerIpPerDay: 2000,
  queueMaxBytesPerIpPerDay: 16 * 1024 * 1024,
  queueMaxTotalBytes: 2 * 1024 * 1024 * 1024,
  storedEnvelopeMaxBytes: 16 * 1024,
  queueBatch: 100,
  reportTtlMs: 180 * 24 * 3600 * 1000,
  maxPeersPerEph: 8,
  maxQueueLength: 20_000,
  avoidTtlMs: 24 * 3600 * 1000,
  avoidMaxPerIp: 200,
  avoidWindowMs: 5 * 60 * 1000,
  avoidPer10Min: 30,
  recentIpTtlMs: 24 * 3600 * 1000,
  maxBufferedBytes: 2 * 1024 * 1024,
};

/** Codes de fermeture WebSocket. */
export const CLOSE = {
  badFrame: 4000,
  authFailed: 4001,
  authTimeout: 4002,
  banned: 4003,
  tooMany: 4004,
  tooLarge: 4009,
  rate: 4029,
  kicked: 4030,
  shutdown: 1001,
} as const;
