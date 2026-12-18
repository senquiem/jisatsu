/** Contrôle d'origine des WebSockets — commun au relais Node et au Worker Cloudflare. */

/**
 * ALLOWED_ORIGINS : liste séparée par des virgules ; vide ou « * » = toute origine acceptée.
 * Les origines sont comparées sans « / » final et en minuscules (scheme://hôte[:port]).
 */
export function parseOrigins(raw: string | undefined): string[] {
  const list = (raw ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
  return list.includes('*') ? [] : list;
}

/**
 * Contrôle d'origine : un navigateur envoie TOUJOURS l'en-tête Origin lors d'une ouverture de WebSocket
 * (l'app web et l'app Android Capacitor, qui charge le même site distant → même origine).
 * Sans en-tête Origin, ce n'est pas un navigateur (outil, test de bout en bout) : le contrôle d'origine
 * ne protège de toute façon que contre un AUTRE SITE ouvert dans un navigateur — un client hors navigateur
 * peut forger l'en-tête. On l'accepte donc ; « null » (iframe isolée, file://) est refusé.
 */
export function originAllowed(allowed: string[], origin: string | undefined): boolean {
  if (!allowed.length || origin === undefined || origin === '') return true;
  return allowed.includes(origin.trim().replace(/\/+$/, '').toLowerCase());
}
