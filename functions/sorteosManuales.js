"use strict";

const crypto = require("node:crypto");
const { permisosDelPanel, permisosAlcanzan } = require("./adminAuth");
const { https: { HttpsError } } = require("firebase-functions");

const ROOT = "sorteos_manuales";
const MAX_BYTES = 4 * 1024 * 1024;
const sha = value => crypto.createHash("sha256").update(value).digest("hex");
const texto = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
const clave = s => s.toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

// El cliente solo necesita saber si hay un archivo disponible. Nunca recibe su ruta.
function pagoVisible(id, registro) {
  const { archivo, huella, ...p } = registro;
  return { ...p, id, tipo: archivo?.tipo || null };
}
function exigir(ok, message, code = "invalid-argument") {
  if (!ok) throw new HttpsError(code, message);
}
function id(value) {
  exigir(typeof value === "string" && /^[\w-]{16,64}$/.test(value), "Identificador inválido.");
  return value;
}

async function autorizar(db, auth) {
  exigir(auth?.uid, "Inicia sesión para continuar.", "unauthenticated");
  const { email, email_verified, admin, metricsOnly } = auth.token;
  const correo = texto(email).toLowerCase();
  const denegado = "Necesitas los permisos de Campañas y Datos de clientes.";
  exigir(!metricsOnly, denegado, "permission-denied");
  if (admin !== true) {
    exigir(correo && !correo.includes("/") && email_verified === true, denegado, "permission-denied");
    const permisos = await permisosDelPanel(db, auth.token);
    exigir(["clientes", "campanas"].every(grupo => permisosAlcanzan(permisos, [grupo])), denegado, "permission-denied");
  }
  return { uid: auth.uid, correo: correo || auth.uid };
}

function datosCampana(d, anterior = {}) {
  const nombre = texto(d.nombre), fecha = texto(d.fecha);
  exigir(nombre.length >= 3 && nombre.length <= 90, "Ingresa el nombre del sorteo (3 a 90 caracteres).");
  // Una pestaña antigua solo conoce el campo singular y podría borrar el resto al editar.
  exigir(!anterior.premios?.length || d.premios !== undefined,
    "Actualiza la página para editar los premios de este sorteo.", "failed-precondition");
  // El primer editor de múltiples premios solo reenviaba el nombre y la cantidad.
  const tienePrecios = anterior.premios?.some(p => p.costoCentimos != null || p.ventaCentimos != null || p.proveedor);
  exigir(!tienePrecios || d.versionPremios === 2,
    "Actualiza la página para conservar los precios y proveedores.", "failed-precondition");
  const lista = d.premios === undefined ? [] : d.premios;
  exigir(Array.isArray(lista) && lista.length <= 50, "El sorteo admite hasta 50 premios.");
  let total = 0;
  const premios = lista.map((item, i) => {
    const nombre = texto(item?.nombre);
    exigir(nombre && nombre.length <= 160, "Revisa el nombre del premio " + (i + 1) + ".");
    exigir(Number.isInteger(item.cantidad) && item.cantidad > 0, "Ingresa una cantidad entera positiva por premio.");
    total += item.cantidad;
    exigir(total <= 50, "El sorteo admite hasta 50 premios en total.");
    const premio = { nombre, cantidad: item.cantidad };
    for (const campo of ["costoCentimos", "ventaCentimos"]) {
      const valor = item[campo];
      if (valor == null) continue;
      exigir(Number.isSafeInteger(valor) && valor >= 0 && valor <= 99999999,
        "Revisa los precios del premio " + (i + 1) + ". Se admiten de S/ 0 a S/ 999 999,99.");
      premio[campo] = valor;
    }
    const proveedor = texto(item.proveedor);
    exigir(item.proveedor == null || (typeof item.proveedor === "string" && proveedor.length <= 160),
      "El proveedor del premio " + (i + 1) + " admite hasta 160 caracteres.");
    if (proveedor) premio.proveedor = proveedor;
    return premio;
  });
  const premio = d.premios === undefined ? texto(d.premio) : (premios[0]?.nombre || "");
  exigir(premio.length <= 160, "El premio admite hasta 160 caracteres.");
  exigir(!fecha || (/^\d{4}-\d{2}-\d{2}$/.test(fecha) && Number.isFinite(Date.parse(fecha))
    && new Date(fecha).toISOString().slice(0, 10) === fecha), "Fecha inválida.");
  return { nombre, premio, premios, fecha };
}

function datosPago(d) {
  const nombre = texto(d.nombre), dni = texto(d.dni);
  const celular = texto(d.celular).replace(/[ ()-]/g, "").replace(/^\+?51(?=9\d{8}$)/, "");
  const operacion = texto(d.operacion).toUpperCase();
  const { metodo, centimos, cantidad } = d;
  exigir(nombre.length >= 3 && nombre.length <= 100 && /\p{L}/u.test(nombre), "Revisa el nombre y los apellidos.");
  exigir(/^\d{8}$/.test(dni), "El DNI debe tener 8 dígitos.");
  exigir(/^9\d{8}$/.test(celular), "Ingresa un celular peruano de 9 dígitos.");
  exigir(["Yape", "Plin", "Transferencia", "Efectivo"].includes(metodo), "Método de pago inválido.");
  exigir(Number.isSafeInteger(centimos) && centimos > 0 && centimos <= 99999999, "Monto inválido.");
  exigir(Number.isInteger(cantidad) && cantidad > 0 && cantidad <= 10000, "Ingresa de 1 a 10 000 tickets.");
  exigir((metodo === "Efectivo" && !operacion) || (/^[A-Z0-9][A-Z0-9 ._-]{0,49}$/.test(operacion)),
    "Indica el número de operación.");
  return { nombre, dni, celular, metodo, operacion, centimos, cantidad };
}

function comprobante(base64, metodo) {
  if (!base64 && metodo === "Efectivo") return null;
  exigir(typeof base64 === "string" && base64.length <= 4 * Math.ceil(MAX_BYTES / 3),
    "Adjunta un comprobante de hasta 4 MB.");
  const bytes = Buffer.from(base64, "base64");
  exigir(bytes.length > 12 && bytes.length <= MAX_BYTES && bytes.toString("base64") === base64, "Archivo inválido.");
  const inicio = bytes.subarray(0, 12).toString("latin1");
  let tipo;
  if (inicio.startsWith("%PDF-") && bytes.subarray(-1024).includes("%%EOF")) tipo = "application/pdf";
  if (inicio.startsWith("\xff\xd8\xff")) tipo = "image/jpeg";
  if (inicio.startsWith("\x89PNG\r\n\x1a\n")) tipo = "image/png";
  if (inicio.startsWith("RIFF") && inicio.endsWith("WEBP")) tipo = "image/webp";
  exigir(tipo, "El comprobante debe ser una imagen JPG, PNG, WebP o un PDF válido.");
  return { bytes, tipo, hash: sha(bytes) };
}

function abierto(snap) {
  exigir(snap.exists, "Sorteo no encontrado.", "not-found");
  const s = snap.data();
  exigir(s.estado === "abierto", "Este sorteo ya terminó.", "failed-precondition");
  return s;
}

function mismaVersion(s, revision) {
  exigir(s.revision === revision, "El sorteo cambió. Actualiza la lista antes de continuar.", "aborted");
}

// Solo las aprobaciones asignan números. El rango y los totales se confirman juntos.
function aprobar(tx, ref, s, pago, usuario) {
  const desde = s.tickets + 1, hasta = s.tickets + pago.cantidad;
  exigir(Number.isSafeInteger(s.centimos + pago.centimos) && Number.isSafeInteger(hasta), "Total fuera de rango.");
  tx.update(ref, { tickets: hasta, centimos: s.centimos + pago.centimos });
  return { estado: "aprobado", desde, hasta, revisadoPor: usuario, revisado: Date.now() };
}

function reservas(ref, p) {
  const locks = ref.collection("reservas");
  const claves = [];
  if (p.operacion) claves.push(locks.doc("op-" + sha(p.metodo + "|" + p.operacion.replace(/[^A-Z0-9]/g, ""))));
  if (p.archivo) claves.push(locks.doc("archivo-" + p.archivo.hash));
  return claves;
}

async function registrar(db, bucket, ref, d, usuario) {
  const pago = datosPago(d);
  const pagoRef = ref.collection("pagos").doc(id(d.pagoId));
  const adjunto = comprobante(d.base64, pago.metodo);
  const huella = sha(JSON.stringify([pago, adjunto?.hash, d.aprobado === true, usuario.uid]));
  const repetido = snap => {
    exigir(snap.data().huella === huella, "Este registro ya se guardó con otros datos.", "already-exists");
    return { id: snap.id, estado: snap.data().estado };
  };
  const previo = await pagoRef.get();
  if (previo.exists) return repetido(previo);

  // Ruta aleatoria por intento. Una subida concurrente nunca pisa el archivo confirmado.
  let file;
  if (adjunto) {
    const ruta = [ROOT, ref.id, pagoRef.id, crypto.randomUUID()].join("/");
    pago.archivo = { ruta, tipo: adjunto.tipo, hash: adjunto.hash };
    file = bucket().file(ruta);
    await file.save(adjunto.bytes, { resumable: false, metadata: {
      contentType: adjunto.tipo, cacheControl: "private, no-store",
    } });
  }
  let conservar = false;
  try {
    const resultado = await db.runTransaction(async tx => {
      const locks = reservas(ref, pago);
      const persona = ref.collection("personas").doc(pago.dni);
      const [actual, campana, titular, ...ocupados] = await tx.getAll(pagoRef, ref, persona, ...locks);
      if (actual.exists) return repetido(actual);
      const s = abierto(campana);
      exigir(!ocupados.some(x => x.exists), "Ya existe esa operación o ese comprobante en este sorteo.", "already-exists");
      if (titular.exists) {
        const anterior = titular.data();
        exigir(clave(anterior.nombre) === clave(pago.nombre) && anterior.celular === pago.celular,
          "El DNI figura con otros datos. Revisa el nombre y el celular.", "failed-precondition");
      }
      const registro = {
        ...pago, huella, numero: s.registros + 1, creado: Date.now(), registradoPor: usuario,
        estado: "pendiente",
      };
      if (d.aprobado === true) Object.assign(registro, aprobar(tx, ref, s, pago, usuario));
      tx.create(pagoRef, registro);
      for (const lock of locks) tx.create(lock, { pagoId: pagoRef.id });
      tx.set(persona, { nombre: pago.nombre, celular: pago.celular, activos: (titular.data()?.activos || 0) + 1 });
      tx.update(ref, {
        registros: registro.numero, pendientes: s.pendientes + (registro.estado === "pendiente" ? 1 : 0),
        revision: s.revision + 1,
      });
      return { id: pagoRef.id, estado: registro.estado, nuevo: true,
        revision: s.revision + 1, pago: pagoVisible(pagoRef.id, registro) };
    });
    conservar = resultado.nuevo;
    return resultado;
  } finally {
    if (file && !conservar) {
      // Ante una respuesta de transacción incierta, nunca borrar un comprobante vinculado.
      try {
        if ((await pagoRef.get()).data()?.archivo?.ruta !== pago.archivo.ruta) await file.delete();
      } catch { console.warn("Revisar archivo sin confirmar de sorteo manual", pagoRef.id); }
    }
  }
}

async function revisar(db, ref, d, usuario) {
  const pagoRef = ref.collection("pagos").doc(id(d.pagoId));
  const motivo = texto(d.motivo);
  exigir(d.estado === "aprobado" || (d.estado === "rechazado" && motivo.length >= 3 && motivo.length <= 160),
    "Indica el motivo del rechazo (3 a 160 caracteres).");
  return db.runTransaction(async tx => {
    const [campana, doc] = await tx.getAll(ref, pagoRef);
    const s = abierto(campana), p = doc.data();
    exigir(p?.estado === "pendiente", "Este registro ya se revisó o no existe.", "failed-precondition");
    let cambios;
    if (d.estado === "aprobado") {
      cambios = aprobar(tx, ref, s, p, usuario);
    } else {
      const persona = ref.collection("personas").doc(p.dni);
      const { activos } = (await tx.get(persona)).data();
      if (activos === 1) tx.delete(persona);
      else tx.update(persona, { activos: activos - 1 });
      for (const lock of reservas(ref, p)) tx.delete(lock);
      cambios = { estado: d.estado, revisado: Date.now(), revisadoPor: usuario, motivo };
    }
    tx.update(pagoRef, cambios);
    tx.update(ref, { pendientes: s.pendientes - 1, revision: s.revision + 1 });
    return { estado: d.estado, revision: s.revision + 1, pago: pagoVisible(pagoRef.id, { ...p, ...cambios }) };
  });
}

function resolver(pagos, d, motor, campana = {}) {
  const personas = new Map();
  for (const p of pagos) {
    const persona = personas.get(p.dni) || { uid: p.dni, nombre: p.nombre, peso: 0, rangos: [] };
    persona.peso += p.cantidad;
    persona.rangos.push([p.desde, p.hasta]);
    personas.set(p.dni, persona);
  }
  const pool = [...personas.values()];
  // El orden y las cantidades proceden de la revisión de la campaña ya guardada.
  const premios = (campana.premios || []).flatMap(p => Array(p.cantidad).fill(p.nombre));
  const n = premios.length || d.ganadores;
  exigir(n === d.ganadores, "Debe haber un ganador por cada premio configurado.");
  exigir(!premios.length || n <= pool.length, "Faltan participantes con tickets aprobados para cubrir los premios.");
  const asignar = (persona, ticket, i) => ({
    ticket, dni: persona.dni, nombre: persona.nombre, premio: premios[i] || campana.premio || "",
  });
  exigir(Number.isInteger(n) && n > 0 && n <= Math.min(50, pool.length),
    "Elige entre 1 y 50 ganadores sin superar el número de participantes aprobados.");
  const huella = sha(JSON.stringify(pool.map(p => [p.uid, p.rangos])));
  if (d.modalidad === "fisico") {
    exigir(Array.isArray(d.numeros) && d.numeros.length === n, "Completa los tickets ganadores.");
    const ganadores = d.numeros.map((ticket, i) => {
      const p = pagos.find(r => Number.isInteger(ticket) && ticket >= r.desde && ticket <= r.hasta);
      exigir(p, "Uno de los tickets no está aprobado.");
      return asignar(p, ticket, i);
    });
    exigir(new Set(ganadores.map(g => g.dni)).size === n, "Solo se admite un premio por persona.");
    return { modalidad: d.modalidad, ganadores, huella };
  }
  exigir(d.modalidad === "digital", "Modalidad inválida.");
  const semilla = crypto.randomBytes(32).toString("hex");
  const siguiente = motor.crearDrbgSha256(semilla);
  const elegidos = motor.elegirGanadoresPonderado(pool, n, siguiente);
  const ganadores = elegidos.map((p, i) => {
    let offset = siguiente(p.peso);
    for (const [a, b] of p.rangos) {
      if (offset <= b - a) return asignar({ dni: p.uid, nombre: p.nombre }, a + offset, i);
      offset -= b - a + 1;
    }
    throw new HttpsError("internal", "Rango de tickets inconsistente.");
  });
  return { modalidad: d.modalidad, ganadores, semilla, huella };
}

async function cerrar(db, ref, d, usuario, motor) {
  const s = abierto(await ref.get());
  mismaVersion(s, d.revision);
  exigir(!s.pendientes && s.tickets > 0, "Revisa los pagos pendientes y confirma al menos un ticket.", "failed-precondition");
  const pagos = [];
  let ultimo = 0;
  do {
    const lote = await ref.collection("pagos").orderBy("numero").startAfter(ultimo).limit(500).get();
    for (const doc of lote.docs) {
      const p = doc.data();
      if (p.estado === "aprobado") pagos.push(p);
      ultimo = p.numero;
    }
    if (lote.size < 500) break;
  } while (ultimo < s.registros);
  pagos.sort((a, b) => a.desde - b.desde);
  exigir(ultimo === s.registros && pagos.reduce((n, p) => n + p.cantidad, 0) === s.tickets,
    "La lista cambió. Actualiza antes de sortear.", "aborted");
  const resultado = resolver(pagos, d, motor, s);
  await db.runTransaction(async tx => {
    // Toda alta o revisión cambia revision, incluso entre páginas del sorteo.
    mismaVersion(abierto(await tx.get(ref)), s.revision);
    tx.update(ref, { estado: "cerrado", resultado, cerradoPor: usuario, cerrado: Date.now(), revision: s.revision + 1 });
  });
  return resultado;
}

function crearServicio({ db, bucket, ...motor }) {
  const raiz = db.collection(ROOT);
  return async (d, context) => {
    const usuario = await autorizar(db, context.auth);
    if (d?.accion === "listar") {
      const snap = await raiz.orderBy("creado", "desc").select("nombre", "fecha", "premio", "premios", "estado",
        "tickets", "pendientes", "centimos", "registros", "creado").get();
      return snap.docs.map(doc => {
        const { premios = [], ...datos } = doc.data();
        return { ...datos, id: doc.id, premios: premios.map(({ nombre, cantidad }) => ({ nombre, cantidad })) };
      });
    }
    const ref = raiz.doc(id(d?.id));
    switch (d.accion) {
      case "crear":
        await db.runTransaction(async tx => {
          const snap = await tx.get(ref);
          const datos = datosCampana(d);
          if (snap.exists) {
            exigir(snap.data().creadoPor.uid === usuario.uid && snap.data().nombre === datos.nombre,
              "Ya existe el sorteo.", "already-exists");
            return;
          }
          tx.create(ref, { ...datos, estado: "abierto", creado: Date.now(), creadoPor: usuario,
            centimos: 0, tickets: 0, pendientes: 0, registros: 0, revision: 1 });
        });
        return { id: ref.id };
      case "editar":
        await db.runTransaction(async tx => {
          const s = abierto(await tx.get(ref));
          mismaVersion(s, d.revision);
          tx.update(ref, { ...datosCampana(d, s), editadoPor: usuario, editado: Date.now(), revision: s.revision + 1 });
        });
        return { id: ref.id };
      case "verificar":
        mismaVersion((await ref.get()).data(), d.revision);
        return { ok: true };
      case "detalle": {
        const cursor = d.cursor ?? 0;
        exigir(Number.isSafeInteger(cursor) && cursor >= 0, "Página inválida.");
        const s = (await ref.get()).data();
        exigir(s, "Sorteo no encontrado.", "not-found");
        if (cursor) mismaVersion(s, d.revision);
        const lote = await ref.collection("pagos").orderBy("numero").startAfter(cursor).limit(300).get();
        const pagos = lote.docs.map(doc => pagoVisible(doc.id, doc.data()));
        mismaVersion((await ref.get()).data(), s.revision);
        return { campana: { ...s, id: ref.id }, pagos };
      }
      case "registrar": return registrar(db, bucket, ref, d, usuario);
      case "revisar": return revisar(db, ref, d, usuario);
      case "comprobante": {
        const pagoRef = ref.collection("pagos").doc(id(d.pagoId));
        const archivo = (await pagoRef.get()).data()?.archivo;
        exigir(archivo?.ruta.startsWith([ROOT, ref.id, pagoRef.id, ""].join("/")), "Sin comprobante.", "not-found");
        const [bytes] = await bucket().file(archivo.ruta).download();
        exigir(sha(bytes) === archivo.hash, "No se pudo verificar el archivo.", "data-loss");
        return { base64: bytes.toString("base64"), tipo: archivo.tipo };
      }
      case "cerrar": return cerrar(db, ref, d, usuario, motor);
      default: throw new HttpsError("invalid-argument", "Acción desconocida.");
    }
  };
}

module.exports = { crearServicio, datosCampana, datosPago, comprobante, resolver };
