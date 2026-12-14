/* Roda a cada 5 min: juros, nome sujo, vencimento e lembretes de documentos */
import { init, tick } from '../lib/core.mjs';
export default async () => { await init(); await tick(); };
export const config = { schedule: '*/5 * * * *' };
