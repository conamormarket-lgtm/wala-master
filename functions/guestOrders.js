// La intención privada conserva la identidad del comprador. El ERP puede cambiar
// el número al aprobar el pedido y el destinatario puede ser otra persona.
const { randomBytes, randomInt, createHash, timingSafeEqual } = require("node:crypto");
const { normEmail, evaluarIntentos } = require("./misPedidosLogic");
const { hitoDeEstadoErp, hitoDeEstadoWala } = require("./ordersLogic");
const { HttpsError } = require("firebase-functions/v1/https");

const digest = (value) => createHash("sha256").update(value).digest("hex");
const matches = (value, hash) => typeof hash === "string" && hash.length === 64 &&
  timingSafeEqual(Buffer.from(digest(value)), Buffer.from(hash, "ascii"));
const numeroValido = /^PD-[A-Z0-9-]{6,64}$/;
const denegar = () => new HttpsError("permission-denied", "Revisa el número de pedido y la clave de seguimiento.");

function prepararInvitado(numero, payload) {
  const email = normEmail(payload.clienteCorreo);
  if (!numeroValido.test(numero) || payload.numeroPedido !== numero ||
      (payload.portalPseudoOrderId && payload.portalPseudoOrderId !== numero) ||
      email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError("invalid-argument", "Revisa tu correo de compra y vuelve a intentarlo.");
  }
  const clave = randomBytes(12).toString("hex").toUpperCase();
  return { clave, registro: { email, hash: digest(clave) } };
}

function materializado(intent, numero) {
  return Boolean(intent?.guest?.email && intent.uid && intent.orderPayload?.numeroPedido === numero &&
    (intent.whatsappSolicitado === true || (intent.pedidoCreado === true &&
      intent.status === "paid_order_created" && intent.pedidoWebId === numero)));
}

function corresponde(pedido, intent, numero) {
  if (!pedido || pedido.data.deletedAt || !materializado(intent, numero)) return false;
  const p = pedido.data;
  if (p.buyerUid && p.buyerUid !== intent.uid && p.buyerUid !== intent.guest.linkedUid) return false;
  if (pedido.coleccion === "pedidos_web") return pedido.id === numero && p.buyerUid === intent.uid;
  return pedido.coleccion === "pedidos" && (p.origenPedidoWebId || p.portalPseudoOrderId) === numero;
}

function estadoPublico(p, intent) {
  const estados = [p.estadoGeneral, p.estadoWala, p.estadoValidacion].filter(Boolean).join(" ");
  if (/anulad|cancelad|rechazad/i.test(estados)) return "anulado";
  if (/pausa/i.test(estados)) return "pausa";
  return hitoDeEstadoErp(p.estadoGeneral) || hitoDeEstadoWala(p.estadoWala) ||
    (p.pagado === true || (intent.status === "paid_order_created" && intent.pedidoCreado)
      ? (intent.cobro?.modalidad === "adelanto" && !p.pagado ? "adelanto" : "pagado") : "recibido");
}

async function enviarCorreo({ email, numero, codigo, confirmacion = false }) {
  const seguimiento = new URL("/seguimiento", process.env.PUBLIC_SITE_URL || "https://www.wala.pe").href;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.GUEST_MAIL_FROM, to: [email], subject: "Seguimiento de tu pedido Walá " + numero,
      text: confirmacion
        ? "Registramos tu pedido " + numero + ".\n\nConsulta su estado sin cuenta en " + seguimiento + "\n" +
          "Tu clave privada es " + codigo + ". Guárdala y no la compartas.\n\n" +
          "Si luego creas una cuenta y verificas este correo, tus pedidos aparecerán en Mis pedidos."
        : "Tu código para consultar el pedido " + numero + " es " + codigo +
          ". Vence en 10 minutos y sirve para una consulta. Si no lo pediste, ignora este correo.",
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("No se pudo entregar el correo");
}

function servicioInvitados({ db, coleccion, buscar, enviar = enviarCorreo }) {
  const intents = db.collection(coleccion);
  async function limitar(ip, tipo, max, ventanaMs) {
    const ref = db.collection("pedidos_vinculo_intentos").doc("guest-" + tipo + "-" + digest(ip));
    const ok = await db.runTransaction(async (t) => {
      const r = evaluarIntentos((await t.get(ref)).data(), Date.now(), { max, ventanaMs });
      if (r.permitido) t.set(ref, r.siguiente);
      return r.permitido;
    });
    if (!ok) throw new HttpsError("resource-exhausted", "Demasiados intentos. Vuelve a probar más tarde.");
  }

  // Reserva una sola entrega por pedido. Un segundo evento (p. ej. pago luego
  // de la solicitud por WhatsApp) nunca invalida la clave mostrada en la web.
  async function confirmar(change) {
    const { id: numero, ref } = change.after;
    if (!materializado(change.after.data(), numero) || materializado(change.before.data(), numero)) return;
    const codigo = randomBytes(12).toString("hex").toUpperCase();
    const email = await db.runTransaction(async (t) => {
      const i = (await t.get(ref)).data();
      if (!materializado(i, numero) || i.guest.mailHash) return null;
      const limite = db.collection("pedidos_vinculo_intentos").doc("guest-recibo-" + digest(i.guest.email));
      const r = evaluarIntentos((await t.get(limite)).data(), Date.now(), { max: 6, ventanaMs: 3600000 });
      if (!r.permitido) return null;
      t.set(limite, r.siguiente);
      t.update(ref, { "guest.mailHash": digest(codigo) });
      return i.guest.email;
    });
    if (email) await enviar({ email, numero, codigo, confirmacion: true });
  }

  async function consultar(data, context) {
    const numero = String(data?.numero || "").trim().toUpperCase();
    const clave = String(data?.clave || "").replace(/[\s-]/g, "").toUpperCase();
    if (!numeroValido.test(numero) || !/^(?:[A-F0-9]{24}|\d{8})$/.test(clave)) throw denegar();
    await limitar(context.rawRequest.ip || "unknown", "lectura", 45, 60000);
    const ref = intents.doc(numero);
    const intent = await db.runTransaction(async (t) => {
      const i = (await t.get(ref)).data();
      if (!materializado(i, numero)) return null;
      if (clave.length === 24) return matches(clave, i.guest.hash) || matches(clave, i.guest.mailHash) ? i : null;
      const otp = i.guest.otp;
      if (!otp || otp.hasta <= Date.now() || otp.intentos >= 5) return null;
      const ok = matches(numero + ":" + clave, otp.hash);
      // También se confirman los intentos incorrectos. Un error dentro de la
      // transacción los desharía y dejaría el código sin límite de intentos.
      t.update(ref, { "guest.otp": ok ? null : { ...otp, intentos: otp.intentos + 1 } });
      return ok ? i : null;
    });
    if (!intent) throw denegar();
    const pedido = await buscar(numero);
    if (!corresponde(pedido, intent, numero)) throw denegar();
    return { numero, estado: estadoPublico(pedido.data, intent) };
  }

  async function recuperar(data, context) {
    if (enviar === enviarCorreo && (!process.env.RESEND_API_KEY || !process.env.GUEST_MAIL_FROM)) {
      throw new HttpsError("failed-precondition", "El envío de códigos aún no está disponible. Usa tu clave o verifica el correo de compra en tu cuenta.");
    }
    const numero = String(data?.numero || "").trim().toUpperCase();
    const email = normEmail(data?.email);
    await limitar(context.rawRequest.ip || "unknown", "correo", 8, 3600000);
    if (!numeroValido.test(numero) || !email) return { ok: true };
    const ref = intents.doc(numero);
    const codigo = String(randomInt(10000000, 100000000));
    const mandar = await db.runTransaction(async (t) => {
      const i = (await t.get(ref)).data();
      if (!materializado(i, numero) || i.guest.email !== email) return false;
      const now = Date.now();
      const r = evaluarIntentos(i.guest.envios, now, { max: 3, ventanaMs: 3600000 });
      if (!r.permitido || now - (i.guest.ultimoEnvio || 0) < 60000) return false;
      t.update(ref, {
        "guest.otp": { hash: digest(numero + ":" + codigo), hasta: now + 600000, intentos: 0 },
        "guest.envios": r.siguiente, "guest.ultimoEnvio": now,
      });
      return true;
    });
    if (mandar) {
      try { await enviar({ email, numero, codigo }); }
      catch { console.warn("No se pudo enviar un código de seguimiento."); }
    }
    return { ok: true };
  }

  // El correo viene del token de Firebase, nunca del formulario de registro.
  // Guardar el uid una sola vez mantiene la asociación si cambia el correo.
  async function deCuenta(cuenta, { soloNuevos = false } = {}) {
    const leer = (campo, valor) => intents.where(campo, "==", valor)
      .select("uid", "guest.email", "guest.linkedUid", "orderPayload.numeroPedido",
        "whatsappSolicitado", "pedidoCreado", "pedidoWebId", "status").get();
    const consultas = soloNuevos ? [] : [leer("guest.linkedUid", cuenta.uid)];
    if (cuenta.emailVerificado && cuenta.email) consultas.push(leer("guest.email", cuenta.email));
    const porId = new Map();
    for (const snap of await Promise.all(consultas)) {
      for (const doc of snap.docs) porId.set(doc.id, doc);
    }
    const encontrados = [];
    async function resolver(doc) {
      const i = doc.data();
      if (soloNuevos && i.guest.linkedUid) return;
      if (!materializado(i, doc.id) || (i.guest.linkedUid && i.guest.linkedUid !== cuenta.uid)) return;
      const pedido = await buscar(doc.id);
      if (!corresponde(pedido, i, doc.id)) return;
      if (!i.guest.linkedUid) {
        const vinculado = await db.runTransaction(async (t) => {
          const actual = (await t.get(doc.ref)).data();
          if (!corresponde(pedido, actual, doc.id) || !cuenta.emailVerificado || actual.guest.email !== cuenta.email) return false;
          if (actual.guest.linkedUid) return actual.guest.linkedUid === cuenta.uid;
          t.update(doc.ref, { "guest.linkedUid": cuenta.uid });
          return true;
        });
        if (!vinculado) return;
      }
      encontrados.push({ ...pedido.data, id: pedido.id, _coleccion: pedido.coleccion });
    }
    const pendientes = [...porId.values()];
    for (let inicio = 0; inicio < pendientes.length; inicio += 8) {
      await Promise.all(pendientes.slice(inicio, inicio + 8).map(resolver));
    }
    return encontrados;
  }

  return { consultar, recuperar, confirmar, deCuenta };
}

module.exports = { prepararInvitado, servicioInvitados, estadoPublico, corresponde };
