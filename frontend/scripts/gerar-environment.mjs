import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const destino = join(__dirname, '..', 'src', 'environments', 'environment.ts');

function normalizarUrl(valor) {
  const limpo = String(valor).trim().replace(/\/+$/, '');
  if (!limpo) return null;
  if (/^https?:\/\//i.test(limpo)) return limpo;
  return `https://${limpo}`;
}

const apiBruta = process.env.API_URL || process.env.NEXT_PUBLIC_API_URL;
const wsBruta = process.env.WS_URL || process.env.NEXT_PUBLIC_WS_URL || apiBruta;

if (!apiBruta) {
  console.error(
    '[gerar-environment] Defina API_URL ou NEXT_PUBLIC_API_URL no ambiente de build.',
  );
  process.exit(1);
}

const apiUrl = normalizarUrl(apiBruta);
const wsUrl = normalizarUrl(wsBruta);

if (!apiUrl || !wsUrl) {
  console.error('[gerar-environment] URL da API inválida.');
  process.exit(1);
}

const conteudo = `export const environment = {
  production: true,
  apiUrl: '${apiUrl}',
  wsUrl: '${wsUrl}',
};
`;

writeFileSync(destino, conteudo, 'utf8');
console.log(`[gerar-environment] apiUrl=${apiUrl} wsUrl=${wsUrl}`);
