/* Roda a cada 20 min: apaga a lista anterior e envia o Top 10 atualizado */
import { init, postTop } from '../lib/core.mjs';
export default async () => { await init(); await postTop(); };
export const config = { schedule: '*/20 * * * *' };
