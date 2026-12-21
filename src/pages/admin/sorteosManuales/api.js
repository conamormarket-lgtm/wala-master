import { getFunctions, httpsCallable } from 'firebase/functions';
import app from '../../../services/firebase/config';

export async function llamar(accion, datos = {}) {
  const servicio = httpsCallable(getFunctions(app), 'sorteosManualesAdmin', { timeout: 120000 });
  return (await servicio({ ...datos, accion })).data;
}

export function leerArchivo(file) {
  if (!file) return null;
  if (file.size > 4 * 1024 * 1024) throw new Error('El archivo supera los 4 MB.');
  return new Promise((resolve, reject) => {
    const lector = new FileReader();
    lector.onload = () => resolve(lector.result.split(',')[1]);
    lector.onerror = () => reject(new Error('No se pudo leer el comprobante.'));
    lector.readAsDataURL(file);
  });
}

export async function cargarComprobante(id, pagoId) {
  const { base64, tipo } = await llamar('comprobante', { id, pagoId });
  return new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type: tipo });
}
