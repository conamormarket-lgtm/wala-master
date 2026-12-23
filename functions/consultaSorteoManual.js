"use strict";

const { randomBytes, createHash, timingSafeEqual } = require("node:crypto");
const { HttpsError } = require("firebase-functions/v1/https");
const { evaluarIntentos } = require("./misPedidosLogic");

const raiz = "sorteos_manuales";
const digest = value => createHash("sha256").update(value).digest("hex");
const dniValido = dni => typeof dni === "string" && /^\d{8}$/.test(dni);
const noDisponible = () => new HttpsError("not-found", "Este sorteo no está disponible para consulta.");
const denegar = () => new HttpsError("permission-denied", "Revisa el código y el DNI o solicita un código nuevo al organizador.");

async function configurarPortal(db, ref, d, usuario) {
  if (typeof d.activo !== "boolean") throw new HttpsError("invalid-argument", "Elige el estado del portal.");
  return db.runTransaction(async tx => {
    const s = (await tx.get(ref)).data();
    if (!s || s.revision !== d.revision) throw new HttpsError("aborted", "Actualiza el sorteo antes de continuar.");
    if (!!s.portalActivo !== d.activo) {
      // Al volver a publicar, las claves emitidas anteriormente siguen revocadas.
      tx.update(ref, { portalActivo: d.activo, versionPortal: (s.versionPortal || 0) + 1,
        portalEditadoPor: usuario, portalEditado: Date.now(), revision: s.revision + 1 });
    }
    return { activo: d.activo };
  });
}

async function emitirCodigo(db, ref, d, usuario) {
  if (!dniValido(d.dni)) throw denegar();
  const persona = ref.collection("personas").doc(d.dni);
  const codigo = randomBytes(8).toString("hex").toUpperCase();
  const vence = Date.now() + 86400000;
  await db.runTransaction(async tx => {
    const [s, p] = await tx.getAll(ref, persona);
    if (!s.data()?.portalActivo) throw noDisponible();
    if (!p.exists || !p.data().activos || p.data().celular !== d.celular) {
      throw new HttpsError("failed-precondition", "Actualiza los datos del participante.");
    }
    tx.update(persona, { consulta: { hash: digest(codigo), vence, version: s.data().versionPortal, uid: usuario.uid } });
  });
  return { codigo: codigo.match(/.{4}/g).join("-"), vence };
}

function validarCodigo(valor, acceso, version) {
  const codigo = typeof valor === "string" ? valor.replace(/[-\s]/g, "").toUpperCase() : "";
  if (!/^[A-F0-9]{16}$/.test(codigo) || !acceso || !(acceso.vence > Date.now()) || acceso.version !== version ||
      !timingSafeEqual(Buffer.from(digest(codigo)), Buffer.from(acceso.hash))) throw denegar();
}

async function limitar(db, ip, tipo) {
  // No se guardan los DNI consultados ni la IP en claro.
  const ref = db.collection(raiz).doc("_portal").collection("intentos").doc(tipo + "-" + digest(ip));
  const ok = await db.runTransaction(async tx => {
    const intento = evaluarIntentos((await tx.get(ref)).data(), Date.now(),
      { max: tipo === "codigo" ? 12 : 30, ventanaMs: 60000 });
    if (intento.permitido) tx.set(ref, intento.siguiente);
    return intento.permitido;
  });
  if (!ok) throw new HttpsError("resource-exhausted", "Demasiadas consultas. Espera un minuto e intenta nuevamente.");
}

async function descargar(bucket, id, pagoId, archivo) {
  if (!archivo?.ruta.startsWith([raiz, id, pagoId, ""].join("/"))) {
    throw new HttpsError("not-found", "Sin comprobante.");
  }
  const [bytes] = await bucket().file(archivo.ruta).download();
  if (digest(bytes) !== archivo.hash) throw new HttpsError("data-loss", "No se pudo verificar el archivo.");
  return { base64: bytes.toString("base64"), tipo: archivo.tipo };
}

// Solo campos públicos. Nunca se serializan los documentos de la campaña o el pago.
function campanaPublica(id, s) {
  return { id, nombre: s.nombre, fecha: s.fecha || "", estado: s.estado,
    premios: s.premios?.length ? s.premios.map(({ nombre, cantidad }) => ({ nombre, cantidad }))
      : s.premio ? [{ nombre: s.premio, cantidad: 1 }] : [] };
}

function pertenece(pago, persona, dni) {
  const normalizar = nombre => nombre.toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return pago?.dni === dni && pago.celular === persona.celular && normalizar(pago.nombre) === normalizar(persona.nombre);
}

function ficha(s, persona, dni, pagos) {
  const ganador = s.resultado?.ganadores?.find(g => g.dni === dni);
  return {
    nombre: persona.nombre, dni, celular: persona.celular,
    ganador: ganador ? { ticket: ganador.ticket, premio: ganador.premio || s.premio || "" } : null,
    pagos: pagos.map(({ id, p }) => ({
      id, creado: p.creado, revisado: p.revisado || null, estado: p.estado,
      metodo: p.metodo, centimos: p.centimos, operacion: p.operacion || "", cantidad: p.cantidad,
      desde: p.desde || null, hasta: p.hasta || null, comprobante: !!p.archivo,
    })),
  };
}

function crearConsulta({ db, bucket }) {
  const coleccion = db.collection(raiz);
  return async (d, contexto) => {
    const accion = d?.accion;
    if (!["sorteos", "estado", "ficha", "comprobante"].includes(accion)) {
      throw new HttpsError("invalid-argument", "Consulta inválida.");
    }
    const privada = accion === "ficha" || accion === "comprobante";
    await limitar(db, contexto.rawRequest.ip || "unknown", privada ? "codigo" : accion);
    if (accion === "sorteos") {
      const snap = await coleccion.where("portalActivo", "==", true)
        .select("nombre", "fecha", "estado", "premios", "premio", "creado").get();
      return snap.docs.sort((a, b) => b.get("creado") - a.get("creado")).map(doc => campanaPublica(doc.id, doc.data()));
    }
    if (!dniValido(d.dni) || typeof d.id !== "string" || !/^[\w-]{16,64}$/.test(d.id)) {
      throw new HttpsError("invalid-argument", "Revisa el sorteo y los ocho dígitos del DNI.");
    }
    const ref = coleccion.doc(d.id);
    const resultado = await db.runTransaction(async tx => {
      const [campana, titular] = await tx.getAll(ref, ref.collection("personas").doc(d.dni));
      const s = campana.data(), persona = titular.data();
      if (!s?.portalActivo) throw noDisponible();
      if (privada) validarCodigo(d.codigo, persona?.consulta, s.versionPortal);
      if (!persona?.activos) return { estado: "sin_registro", tickets: 0 };
      const pagos = ref.collection("pagos");
      if (accion === "comprobante") {
        if (typeof d.pagoId !== "string" || !/^[\w-]{16,64}$/.test(d.pagoId)) throw denegar();
        const pago = (await tx.get(pagos.doc(d.pagoId))).data();
        if (!pertenece(pago, persona, d.dni)) throw denegar();
        return pago.archivo || null;
      }
      const consulta = pagos.where("dni", "==", d.dni);
      if (accion === "estado") {
        const docs = await tx.get(consulta.select("estado", "cantidad"));
        const tickets = docs.docs.reduce((n, doc) => n + (doc.get("estado") === "aprobado" ? doc.get("cantidad") : 0), 0);
        return { estado: tickets ? "inscrito" : "pendiente", tickets };
      }
      const docs = await tx.get(consulta);
      const propios = docs.docs.map(doc => ({ id: doc.id, p: doc.data() }))
        .filter(({ p }) => pertenece(p, persona, d.dni)).sort((a, b) => a.p.numero - b.p.numero);
      return ficha(s, persona, d.dni, propios);
    }, { readOnly: true });
    return accion === "comprobante" ? descargar(bucket, ref.id, d.pagoId, resultado) : resultado;
  };
}

module.exports = { crearConsulta, configurarPortal, emitirCodigo, descargar };
