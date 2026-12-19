// Solo la última compra en esta pestaña. Nunca enviar la clave en la URL,
// en la analítica ni a la pasarela. La copia manual sirve en otro dispositivo.
const STORAGE = 'wala.seguimiento.invitado';
let memoria;

export function recordarSeguimiento(numero, clave) {
  if (!numero || !clave) return;
  memoria = { numero, clave, hasta: Date.now() + 2 * 60 * 60 * 1000 };
  try { sessionStorage.setItem(STORAGE, JSON.stringify(memoria)); } catch { /* navegación privada */ }
}

export function olvidarSeguimiento() {
  memoria = undefined;
  try { sessionStorage.removeItem(STORAGE); } catch { /* navegación privada */ }
}

export function ultimoSeguimiento() {
  try { memoria ??= JSON.parse(sessionStorage.getItem(STORAGE)); } catch { /* navegación privada */ }
  if (memoria?.hasta > Date.now()) return { numero: memoria.numero, clave: memoria.clave };
  olvidarSeguimiento();
  return null;
}

export const agruparClave = (clave) => clave.match(/.{1,4}/g)?.join('-') || '';
