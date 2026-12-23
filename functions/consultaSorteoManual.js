"use strict";

const { randomBytes, createHash, timingSafeEqual } = require("node:crypto");
const { HttpsError } = require("firebase-functions/v1/https");
const { evaluarIntentos } = require("./misPedidosLogic");
const { metodos, texto, claveNombre, nombreValido, celularPeru, operacionValida, reservaOperacion } = require("./identidadSorteoManual");

const raiz = "sorteos_manuales";
const digest = value => createHash("sha256").update(value).digest("hex");
const dniValido = dni => typeof dni === "string" && /^\d{8}$/.test(dni);
const noDisponible = () => new HttpsError("not-found", "Este sorteo no está disponible para consulta.");
const denegar = () => new HttpsError("permission-denied", "Revisa el código y el dato de búsqueda o solicita un código nuevo al organizador.");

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

function criterio(d) {
  const campos = ["dni", "nombre", "celular", "operacion"].filter(k => d[k] !== undefined);
  const valor = d[campos[0]];
  if (campos.length !== 1 || typeof valor !== "string" || valor.length > 160) {
    throw new HttpsError("invalid-argument", "Ingresa un solo dato de búsqueda.");
  }
  const tipo = campos[0];
  if (tipo === "dni" && dniValido(valor)) return { tipo, valor };
  if (tipo === "nombre" && nombreValido(texto(valor))) return { tipo, valor: texto(valor) };
  if (tipo === "celular" && /^9\d{8}$/.test(celularPeru(valor))) return { tipo, valor: celularPeru(valor) };
  if (tipo === "operacion" && operacionValida(texto(valor).toUpperCase())) return { tipo, valor: texto(valor).toUpperCase() };
  const errores = {
    dni: "Ingresa los ocho dígitos del DNI.", nombre: "Ingresa tus nombres y apellidos completos.",
    celular: "Ingresa un celular peruano de nueve dígitos.", operacion: "Revisa el número de operación.",
  };
  throw new HttpsError("invalid-argument", errores[tipo]);
}

// Nunca se devuelve al navegador la lista de coincidencias ni el DNI resuelto.
async function buscarTitulares(tx, ref, { tipo, valor }) {
  const personas = ref.collection("personas");
  if (tipo === "operacion") {
    // La misma referencia puede existir en dos métodos. Las reservas se liberan al rechazar.
    const reservas = await tx.getAll(...metodos.map(m => ref.collection("reservas").doc(reservaOperacion(m, valor))));
    const pagos = reservas.filter(r => r.exists).map(r => ref.collection("pagos").doc(r.get("pagoId")));
    if (!pagos.length) return [];
    const docs = await tx.getAll(...pagos, { fieldMask: ["dni", "estado"] });
    return [...new Set(docs.filter(p => p.exists && ["pendiente", "aprobado"].includes(p.get("estado")))
      .map(p => p.get("dni")))];
  }
  // Dos coincidencias bastan para pedir el DNI. El nombre original permite
  // encontrar los registros anteriores al campo nombreClave por su grafía exacta.
  const ids = async (campo, dato) => (await tx.get(personas.where(campo, "==", dato).limit(2).select())).docs.map(doc => doc.id);
  if (tipo === "celular") return ids("celular", valor);
  const porNombre = await Promise.all([ids("nombreClave", claveNombre(valor)), ids("nombre", valor)]);
  return [...new Set(porNombre.flat())];
}

function pertenece(pago, persona, dni) {
  return pago?.dni === dni && pago.celular === persona.celular && claveNombre(pago.nombre) === claveNombre(persona.nombre);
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
    if (typeof d.id !== "string" || !/^[\w-]{16,64}$/.test(d.id)) {
      throw new HttpsError("invalid-argument", "Revisa el sorteo seleccionado.");
    }
    const busqueda = criterio(d);
    const ref = coleccion.doc(d.id);
    const resultado = await db.runTransaction(async tx => {
      const personas = ref.collection("personas");
      const [campana, directo] = busqueda.tipo === "dni" ?
        await tx.getAll(ref, personas.doc(busqueda.valor)) : [await tx.get(ref)];
      const s = campana.data();
      if (!s?.portalActivo) throw noDisponible();
      const candidatos = directo ? [directo.id] : await buscarTitulares(tx, ref, busqueda);
      if (candidatos.length !== 1) {
        if (privada) throw denegar();
        return { estado: candidatos.length ? "ambiguo" : "sin_registro", tickets: 0 };
      }
      const dni = candidatos[0];
      const persona = (directo || await tx.get(personas.doc(dni))).data();
      if (privada) validarCodigo(d.codigo, persona?.consulta, s.versionPortal);
      if (!persona?.activos) return { estado: "sin_registro", tickets: 0 };
      const pagos = ref.collection("pagos");
      if (accion === "comprobante") {
        if (typeof d.pagoId !== "string" || !/^[\w-]{16,64}$/.test(d.pagoId)) throw denegar();
        const pago = (await tx.get(pagos.doc(d.pagoId))).data();
        if (!pertenece(pago, persona, dni)) throw denegar();
        return pago.archivo || null;
      }
      const consulta = pagos.where("dni", "==", dni);
      if (accion === "estado") {
        const docs = await tx.get(consulta.select("estado", "cantidad"));
        const tickets = docs.docs.reduce((n, doc) => n + (doc.get("estado") === "aprobado" ? doc.get("cantidad") : 0), 0);
        return { estado: tickets ? "inscrito" : "pendiente", tickets };
      }
      const docs = await tx.get(consulta);
      const propios = docs.docs.map(doc => ({ id: doc.id, p: doc.data() }))
        .filter(({ p }) => pertenece(p, persona, dni)).sort((a, b) => a.p.numero - b.p.numero);
      return ficha(s, persona, dni, propios);
    }, { readOnly: true });
    return accion === "comprobante" ? descargar(bucket, ref.id, d.pagoId, resultado) : resultado;
  };
}

module.exports = { crearConsulta, configurarPortal, emitirCodigo, descargar };
