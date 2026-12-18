/**
 * Génère la paire de clés du journal légal.
 *   npm run legal:keygen
 * - La clé PUBLIQUE va sur le serveur (LEGAL_LOG_PUBLIC_KEY).
 * - La clé PRIVÉE ne va JAMAIS sur le serveur : imprimez-la / gardez-la sur une clé USB au coffre.
 *   Elle ne sert qu'à déchiffrer un export sur réquisition judiciaire (npm run legal:decrypt).
 */
import { generateLegalKeyPair } from '../src/core/legal';

const k = await generateLegalKeyPair();
console.log('\nClé PUBLIQUE (à mettre dans LEGAL_LOG_PUBLIC_KEY sur le serveur) :\n');
console.log(k.publicKey);
console.log('\nClé PRIVÉE (à garder HORS du serveur, en lieu sûr — sans elle, le journal est illisible) :\n');
console.log(k.privateKey);
console.log('');
