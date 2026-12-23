/**
 * Cloud Function HTTP: el ERP debe llamar a esta URL cuando cree un pedido.
 * Crea la cuenta en el Portal (Auth + Firestore users) si el correo no tiene cuenta.
 * Una sola cuenta por email; contraseña inicial ALEATORIA + enlace de restablecimiento (H-03).
 */
require('./firebaseRuntimeProject').ensureProjectEnv(process.env);
const functions = require("firebase-functions");
const admin = require("firebase-admin");
const { FieldValue } = require("firebase-admin/firestore"); // robusto en emulador (FieldValue puede ser undefined ahí)
const crypto = require("crypto");
const { congelarDisenos, marcarCreacionesDelPedido, disenoCompartido } = require("./pedidoDisenos");
const { precioDeCatalogo } = require("./catalogPricing");
const { createCartValidator } = require("./cartValidation");
const {
  ADVANCE_TYPE,
  ADVANCE_AMOUNT_USD,
  ADVANCE_TTL_MS,
  validateCreatePayload,
  paymentLinkId,
  safeEqual,
  callbackSignature,
  isExpired,
} = require("./internationalAdvanceLogic");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const {
  BALLSORT_REWARD, STREAK_DATES_BONUS, SURVEY_REWARD_MAX, REWARD_COINS_PER_ORDER,
  limaTodayStr, limaWeekStartStr, applyDebit, randomPassword, pickWeightedPrize, verifyWebhookSignature,
  limaNow, felicidadKapiHoy, KAPI_HAPPINESS_STEP,
} = require("./economyLogic");
const {
  normalizarPremio, normalizarConfig, premioDisponible, premiosDeHoy,
  sortearPremio, esCupon, textoPremio, sumarDiaRuleta,
} = require("./ruletaLogic");
const { palabraDelDia } = require("./wordleWords");
const { calcularRecompensaFechas } = require("./fechasLogic");
const { totalEsperadoCheckout, toleranciaCheckout, repartoTopeCupon, monedasDeLinea, topeDeMarca } = require("./checkoutTotals");
const primeraCompraLogic = require("./primeraCompraLogic");
const niveles = require("./nivelesLogic");
const popupsEmbudo = require("./popupsEmbudo");
const { adminConPermiso } = require("./adminAuth");
const { mensajeFueraDeFechas } = require("./sorteoFechas");
const pagos = require("./pagosLogic");
const erpCobranza = require("./erpCobranzaLogic");
const constancia = require("./constanciaPago");
const referidos = require("./referidosLogic");
const bolitas = require("./bolitasLogic");
const pichanga = require("./pichangaLogic");
const tarjetas = require("./tarjetasGuardadas");

admin.initializeApp();
exports.applyLumiBlackFriday2026 = require('./lumiBlackFriday').applyLumiBlackFriday2026;
exports.kapiAssistant = require('./kapiFunction').kapiAssistant;
const auth = admin.auth();
// A16: human-confirmed vouchers. Auth/scope checks precede all database or storage IO.
const { createHandler: createKentaReceiptHandler } = require('./kentaReceiptHandler');
const { createService: createKentaReceiptService } = require('./kentaReceiptService');
exports.registerKentaReceipt = functions.region('us-central1')
  .runWith({ minInstances: 0, maxInstances: 2, memory: '256MB', timeoutSeconds: 120 })
  .https.onRequest(createKentaReceiptHandler({
    getSecret: () => process.env.KENTA_ORDER_STAGE_CALLBACK_SECRET || process.env.KENTA_PAYMENT_CALLBACK_SECRET,
    getConfig: () => ({ owner: process.env.KENTA_COLLECTION_SOURCE_TENANT,
      lineKeys: String(process.env.KENTA_RECEIPT_LINE_KEYS || '').split(',').map(s=>s.trim()).filter(Boolean) }),
    service: payload => createKentaReceiptService({ db: getErpDb(), bucket: admin.storage().bucket(), FieldValue })(payload),
  }));
// Diagnostic batches go to Cloud Logging, not to the shared Firestore database.
const { createMetricsHandler } = require('./clientReadMetrics');
exports.collectClientFirestoreReads = functions.region('us-central1')
  .runWith({ minInstances: 0, maxInstances: 2, memory: '128MB', timeoutSeconds: 15 })
  .https.onRequest(createMetricsHandler({
    project: process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || 'sistema-gestion-3b225',
    verifyToken: token => auth.verifyIdToken(token),
    log: (message, data) => functions.logger.info(message, data),
    extraPublicOrigins: (process.env.READ_METRICS_PUBLIC_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
  }));
const db = admin.firestore();
exports.sorteosManualesAdmin = functions
  .runWith({ memory: "512MB", timeoutSeconds: 120 })
  .https.onCall(require("./sorteosManuales").crearServicio({
    db, bucket: () => admin.storage().bucket(), crearDrbgSha256, elegirGanadoresPonderado,
  }));
exports.consultarSorteoManual = functions
  .runWith({ memory: "512MB", timeoutSeconds: 60 })
  .https.onCall(require("./consultaSorteoManual").crearConsulta({ db, bucket: () => admin.storage().bucket() }));
const PORTAL_USERS_COLLECTION = "portal_clientes_users";

// Configuración de la ruleta. El doc puede no existir: normalizarConfig() da los
// valores de casa, así que la ruleta funciona sin que el admin lo haya tocado.
const RULETA_CONFIG_DOC = "ruletaConfig/settings";

const MIN_PASSWORD_LENGTH = 6;

// ── Autorización (Fase 0, H-01/H-09) ──────────────────────────────────────────
// El llamante es admin si tiene el custom claim `admin: true`. El doc
// adminUsers/{uid} solo vale para las cuentas de ADMIN_BRIDGE_EMAILS (ver
// ./adminAuth.js). Una persona de Configuración › Equipo (adminRoles) entra a
// las funciones de sus grupos del menú: `grupos` es la lista que pide la
// función ([] = solo superadmin). Sin `grupos`, solo las cuentas principales.
async function callerIsAdmin(context, grupos = null) {
  return adminConPermiso(db, context, grupos);
}

// ── Acceso al Firebase del ERP (Fase 0, H-02) ─────────────────────────────────
// Los pedidos viven en el proyecto del ERP. Para validarlos server-side se
// inicializa una segunda app con la cuenta de servicio del ERP, provista como
// secret JSON en ERP_SERVICE_ACCOUNT. Si no está configurada, devuelve null y
// el llamador debe FALLAR CERRADO (no acreditar monedas sin validar el pedido).
let erpApp = null;
function getErpDb() {
  const raw = process.env.ERP_SERVICE_ACCOUNT;

  // En este proyecto, las colecciones del ERP/WALA están en el mismo Firestore:
  // pedidos, pedidos_web y wala_pedidos viven dentro de sistema-gestion-3b225.
  // Por eso, si no existe ERP_SERVICE_ACCOUNT, usamos el Firestore principal.
  if (!raw) {
    console.warn(
      "getErpDb: ERP_SERVICE_ACCOUNT no configurado; usando Firestore principal del mismo proyecto."
    );
    return db;
  }

  if (!erpApp) {
    try {
      const sa = JSON.parse(raw);
      erpApp = admin.initializeApp(
        { credential: admin.credential.cert(sa) },
        "erp"
      );
    } catch (e) {
      console.error(
        "ERP_SERVICE_ACCOUNT inválido (no es JSON de service account):",
        e.message
      );

      // Fallback seguro para este proyecto, porque pedidos/wala_pedidos están en el mismo Firestore.
      return db;
    }
  }

  return erpApp.firestore();
}

// ── Checkout diferido ────────────────────────────────────────────────────────
// Confirmar los datos del checkout NO debe crear un pedido visible en el ERP.
// Se guarda una intención privada y el pedido se materializa únicamente después
// de un pago aprobado. WhatsApp crea el pedido directamente desde el frontend al
// pulsar su botón, por lo que nunca utiliza esta rutina de finalización pagada.
const CHECKOUT_INTENTS_COLLECTION = "checkout_payment_intents";
const { prepararInvitado, servicioInvitados } = require("./guestOrders");
const invitados = servicioInvitados({
  db, coleccion: CHECKOUT_INTENTS_COLLECTION,
  buscar: (numero) => buscarPedidoPorCodigoWeb(getErpDb() || db, numero),
});
exports.consultarPedidoInvitado = functions.https.onCall(invitados.consultar);
// Sin proveedor configurado, la clave de la pantalla y la vinculación
// por Firebase Auth funcionan igual. El correo nunca bloquea el pago.
const correoInvitados = functions.runWith(process.env.GUEST_MAIL_FROM ? { secrets: ["RESEND_API_KEY"] } : {});
exports.solicitarCodigoPedido = correoInvitados.https.onCall(invitados.recuperar);
if (process.env.GUEST_MAIL_FROM) {
  exports.confirmarPedidoInvitado = correoInvitados.firestore
    .document(CHECKOUT_INTENTS_COLLECTION + "/{id}").onUpdate(invitados.confirmar);
}

function checkoutOrderId(orderPayload) {
  return String(orderPayload && (orderPayload.portalPseudoOrderId || orderPayload.numeroPedido) || "")
    .trim()
    .replace(/[/\\#?[\].]/g, "-");
}

// Estados en los que una intención ya no se puede cobrar: sus monedas
// reservadas se devolvieron (otra confirmación de datos la reemplazó, o venció
// sin pagarse). Cobrarla daría el descuento sin gastar las monedas.
const INTENCION_NO_COBRABLE = new Set(["reemplazada", "vencida"]);

// El checkout llama a sus funciones con { precalentar: true } al abrirse, para que
// no estén frías (4-5 s) cuando el cliente confirma o paga. Lo lento de la primera
// llamada de cada instancia es cargar el cliente de Firestore, así que se hace una
// lectura mínima. No escribe nada.
const esPrecalentamiento = (data) => !!data && data.precalentar === true;
async function precalentar() {
  await db.doc("config/fx").get().catch(() => {});
  return { listo: true };
}

// Una reserva de monedas sin pedido en el ERP se devuelve pasado este plazo.
const CHECKOUT_RESERVA_VENCE_MS = 48 * 60 * 60 * 1000;

// ── Referidos en el checkout ─────────────────────────────────────────────────
// El navegador manda el referralId que guardó al abrir el enlace. Si el enlace
// sigue vigente y no es de quien compra, el servidor lo deja en el pedido como
// `referido`; el ERP lo copia al pedido aprobado, y reclamar y "Ver pedido"
// exigen que coincida (ver functions/referidosLogic.js). Nunca frena la compra:
// ante cualquier duda, el pedido sale sin referido.
async function duenoDeCodigo(codigo) {
  const code = String(codigo || "").trim().toUpperCase();
  if (!code || code.length > 20) return null;
  const q = await db.collection(PORTAL_USERS_COLLECTION).where("referralCode", "==", code).limit(1).get();
  return q.empty ? null : { uid: q.docs[0].id, perfil: q.docs[0].data() || {}, code };
}

// Lo que tenga el pedido: el último link que abrió este navegador si sigue
// vigente; si no, la invitación con la que se creó la cuenta (30 días, hasta
// su primera compra). Una compra paga a un solo link.
async function referidoParaCheckout(referralId, uid, intentId) {
  const ahoraMs = Date.now();
  const valido = async (id, r) => {
    if (!referidos.referidoVigenteParaCheckout(r, { ahoraMs, intentId, uid })) return null;
    const dueno = await duenoDeCodigo(r.referrerCode);
    if (!dueno || (uid && dueno.uid === uid)) return null; // su propio link
    return { referralId: id, referrerCode: r.referrerCode, tipo: r.tipo || "producto" };
  };
  try {
    const id = String(referralId || "").trim();
    if (id && !id.includes("/")) {
      const snap = await db.collection("referrals").doc(id).get();
      const directo = snap.exists ? await valido(id, snap.data() || {}) : null;
      if (directo) return directo;
    }
    if (!uid) return null;
    const inv = await db.collection("referrals").where("invitadoUid", "==", uid).limit(1).get();
    return inv.empty ? null : await valido(inv.docs[0].id, inv.docs[0].data() || {});
  } catch (e) {
    console.warn(`referidoParaCheckout: no se pudo validar ${referralId}:`, e.message);
    return null;
  }
}

// Al crearse el pedido (WhatsApp o pago aprobado), el referido pasa a
// "Compró". Antes lo escribía el navegador después de la compra, con el monto
// que quisiera y sobre cualquier referido. Cada referido es UNA persona y UNA
// compra: si ya tiene otro pedido, no se toca.
async function vincularCompraReferido(orderId, payload) {
  const referralId = payload && payload.referido && payload.referido.referralId;
  if (!referralId) return;
  const ref = db.collection("referrals").doc(String(referralId));
  try {
    // Quién compró, para que quien refirió vea "Ana compró" (solo el primer nombre).
    let nombre = null;
    if (payload.userId) {
      const perfil = await db.collection(PORTAL_USERS_COLLECTION).doc(String(payload.userId)).get();
      nombre = perfil.exists ? referidos.primerNombre(perfil.data()) : null;
    }
    if (!nombre) nombre = referidos.primerNombre({ displayName: payload.clienteNombre || payload.clienteNombreCompleto });
    // Qué compró: el link puede ser de un producto y la compra de otro (vale
    // cualquier compra en 36 h). Mis Referidos lo muestra para que no se lea
    // como que compró lo que se compartió.
    const productosComprados = referidos.nombresProductos(payload.productos);
    await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists) return;
      const r = snap.data() || {};
      if (r.orderId && String(r.orderId) !== String(orderId)) return;
      if (!["sent", "clicked", "registered", "purchased"].includes(r.status)) return;
      t.update(ref, {
        status: "purchased",
        orderId: String(orderId),
        orderTotal: Number(payload.montoTotal) || 0,
        ...(r.purchasedAt ? {} : { purchasedAt: FieldValue.serverTimestamp() }),
        ...(!r.visitanteNombre && nombre ? { visitanteNombre: nombre } : {}),
        ...(productosComprados.length ? { productosComprados } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
  } catch (e) {
    console.warn(`vincularCompraReferido: ${orderId} no se vinculó a ${referralId}:`, e.message);
  }
}

// El pedido de un referido, esté donde esté. El ERP, al aprobar, BORRA
// pedidos_web/{código web} y crea pedidos/{número nuevo} con
// origenPedidoWebId = código web (sistema/components/tabs/ventas-tab.tsx,
// handleApproveWebOrder). Buscar solo por el código web daba "no existe"
// justo cuando el pedido ya estaba aprobado o entregado.
async function buscarPedidoPorCodigoWeb(erpDb, codigo) {
  const id = String(codigo || "").trim();
  if (!id || id.includes("/")) return null;
  for (const campo of ["origenPedidoWebId", "portalPseudoOrderId"]) {
    const q = await erpDb.collection("pedidos").where(campo, "==", id).limit(1).get();
    if (!q.empty) return { coleccion: "pedidos", id: q.docs[0].id, data: q.docs[0].data() || {} };
  }
  for (const coll of ["pedidos_web", "pedidos"]) {
    const snap = await erpDb.collection(coll).doc(id).get();
    if (snap.exists) return { coleccion: coll, id: snap.id, data: snap.data() || {} };
  }
  return null;
}

// ── Promo "Tu primera compra puede salir gratis" (functions/primeraCompra.js) ──
// Saldo de bienvenida, pausa de monedas y cupones en la semana de bienvenida y
// premio de S/ 10 por amigo. Lo usan el checkout, la creación del pedido, los
// canjes y el reinicio de monedas.
const primeraCompra = require("./primeraCompra")({
  db, getErpDb, callerIsAdmin, duenoDeCodigo, buscarPedidoPorCodigoWeb, walaOrdersCollection: "wala_pedidos",
});
for (const [nombre, fn] of Object.entries(primeraCompra.callables)) exports[nombre] = fn;

async function readCheckoutIntent(intentId, context, { exigirVigente = false } = {}) {
  const id = String(intentId || "").trim();
  if (!id) throw new functions.https.HttpsError("invalid-argument", "Falta la intención de pago.");
  const snap = await db.collection(CHECKOUT_INTENTS_COLLECTION).doc(id).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "La intención de pago no existe.");
  const intent = snap.data() || {};
  if (context && intent.uid && intent.uid !== context.auth?.uid) {
    throw new functions.https.HttpsError("permission-denied", "Esta intención pertenece a otro usuario.");
  }
  if (exigirVigente) exigirIntencionCobrable(intent);
  return { id, ref: snap.ref, intent, orderPayload: intent.orderPayload || {} };
}

function exigirIntencionCobrable(intent) {
  if (intent.status === "paid_order_created") {
    throw new functions.https.HttpsError("failed-precondition",
      "Este pedido ya está pagado. Lo encuentras en «Mis pedidos».");
  }
  if (INTENCION_NO_COBRABLE.has(intent.status)) {
    throw new functions.https.HttpsError("failed-precondition",
      "Este pago ya no es válido porque confirmaste tus datos de nuevo o pasó demasiado tiempo. Recarga la página.");
  }
}

// ── Un cobro a la vez por pedido ─────────────────────────────────────────────
// Estados de una intención: prepared → cobrando → paid_order_created.
// "cobrando" se pone en transacción ANTES de llamar a la pasarela: un doble
// clic, dos pestañas o un reintento con otra tarjeta ya no generan dos cargos
// sobre el mismo pedido. Si la pasarela rechaza, vuelve a "prepared". Si la
// llamada se corta sin respuesta (no se sabe si cobró), queda en "cobrando": el
// webhook verificado lo cierra si el cargo existió, y pasados
// pagos.COBRO_EN_CURSO_MS se puede reintentar.
// Los cobros que no son de una intención (saldo de un pedido, enlace, ticket)
// usan el mismo cerrojo en cobros_en_curso/{clave}.
const COBROS_EN_CURSO_COLLECTION = "cobros_en_curso";
// Cobros que necesitan que alguien los revise: cobrado sin pedido, dos cobros
// del mismo pedido, respuesta perdida de la pasarela… Solo servidor.
const PAGOS_ANOMALIAS_COLLECTION = "pagos_anomalias";

const MSG_COBRO_EN_CURSO =
  "Ya hay un pago en proceso para este pedido. Espera unos minutos antes de volver a intentarlo.";

async function reservarCobroIntencion(intentRef, uid, metodo) {
  await db.runTransaction(async (t) => {
    const snap = await t.get(intentRef);
    if (!snap.exists) throw new functions.https.HttpsError("not-found", "La intención de pago no existe.");
    const intent = snap.data() || {};
    if (intent.uid && intent.uid !== uid) {
      throw new functions.https.HttpsError("permission-denied", "Esta intención pertenece a otro usuario.");
    }
    exigirIntencionCobrable(intent);
    if (pagos.cobroEnCursoVigente(intent)) {
      throw new functions.https.HttpsError("already-exists", MSG_COBRO_EN_CURSO);
    }
    t.update(intentRef, {
      status: "cobrando",
      cobroMetodo: metodo,
      cobroIniciadoAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

// La pasarela rechazó el cobro: el pedido se puede volver a intentar.
async function liberarCobroIntencion(intentRef) {
  try {
    await db.runTransaction(async (t) => {
      const snap = await t.get(intentRef);
      if (!snap.exists || snap.data().status !== "cobrando") return;
      t.update(intentRef, {
        status: "prepared",
        cobroIniciadoAt: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
  } catch (e) {
    console.warn("liberarCobroIntencion: no se pudo liberar", intentRef.id, e.message);
  }
}

async function reservarCobroGenerico(clave, uid, metodo) {
  const ref = db.collection(COBROS_EN_CURSO_COLLECTION).doc(clave.replace(/\//g, "__"));
  await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (snap.exists && pagos.cobroEnCursoVigente(snap.data())) {
      throw new functions.https.HttpsError("already-exists", MSG_COBRO_EN_CURSO);
    }
    t.set(ref, {
      clave, uid, metodo,
      status: "cobrando",
      cobroIniciadoAt: FieldValue.serverTimestamp(),
    });
  });
  return ref;
}

async function liberarCobroGenerico(ref) {
  if (!ref) return;
  try {
    await ref.set({ status: "libre", liberadoAt: FieldValue.serverTimestamp() }, { merge: true });
  } catch (e) {
    console.warn("liberarCobroGenerico: no se pudo liberar", ref.id, e.message);
  }
}

async function registrarAnomaliaPago(id, datos) {
  try {
    await db.collection(PAGOS_ANOMALIAS_COLLECTION).doc(String(id).replace(/\//g, "__")).set({
      ...datos,
      revisado: false,
      createdAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  } catch (e) {
    console.error("registrarAnomaliaPago: no se pudo registrar", id, e.message, datos);
  }
}

// ── Verificación de precio/stock reales contra el catálogo ──────────────────
// Recorre un mapa de productos (mismo formato que orderPayload.productos:
// valores con productoId/cantidad/precio/personalizado/esCombo — el que arma
// el checkout) y lanza HttpsError con un
// mensaje claro en el primer problema real que encuentra. `lector` es
// opcional: se pasa la transacción (t) para leer dentro de una (como hace
// prepareCheckoutPayment) o se omite para leer suelto (validateCartPricingSecure,
// para flujos que crean el pedido directo sin pasar por una intención).
//
// Por qué existe: de aquí en adelante (processCulqiPayment /
// createPaypalOrderSecure) el monto queda BLOQUEADO tal cual llegó —
// bloqueado no es lo mismo que correcto: sin esto, un precio que cambió (o un
// producto que se agotó) después de agregarse al carrito se cobraba igual.
// Reusa precioDeCatalogo (misma regla que ya usa calcularDescuentoCupon, más
// abajo en este archivo) para no inventar una segunda fórmula de precio.
// Precio solo se exige en los NO personalizados (el diseño tiene un costo
// aparte que no se puede reconstruir aquí); el stock se revisa en ambos.
// Combos incluidos: un combo es un documento de productos_wala más, con su
// propio price/salePrice/inStock de paquete (NO una suma de sus piezas —
// comboItems solo define qué imagen mostrar, no precio ni stock propio), así
// que se valida con el mismo criterio que un producto simple.
const verificarPreciosYStock = createCartValidator({ db, HttpsError: functions.https.HttpsError });

// Callable standalone para flujos que crean el pedido DIRECTO, sin pasar por
// prepareCheckoutPayment (lo usaba el pago de las landings de K-CHERO, que se
// retiraron el 2026-10-19). Mismo criterio que prepareCheckoutPayment, vía la
// misma función verificarPreciosYStock — no es una segunda validación distinta.
// "wala.pe/ver/<id>": la creación de un pedido (o publicada) para quien abre
// el enlace del WhatsApp, sin sesión. Ver disenoCompartido (pedidoDisenos.js).
exports.verDisenoCompartido = functions.https.onCall(async (data) => {
  const ids = String((data && data.id) || "").split(",");
  return disenoCompartido(db, ids);
});

exports.validateCartPricingSecure = functions.https.onCall(async (data) => {
  const productos = data && data.productos;
  if (!productos || typeof productos !== "object") {
    throw new functions.https.HttpsError("invalid-argument", "Faltan los productos a verificar.");
  }
  // El subtotal y el tope de monedas del servidor (el % de la marca de cada producto): la app los usa para ofrecer
  // "Usar N monedas" con la misma cuenta que después revisa prepareCheckoutPayment.
  const { subtotal, topeMonedas } = await verificarPreciosYStock(productos, null);
  return { ok: true, subtotal, topeMonedas };
});

// Reserva de monedas de un checkout anterior de este usuario que se puede
// devolver: su intención sigue sin pagar y el pedido no existe en el ERP (ni
// por tarjeta ni por WhatsApp). Se mira FUERA de la transacción porque el ERP es
// otro proyecto. Ante la duda (ERP no disponible) no se libera nada.
async function reservaCheckoutLiberable(uid, intentIdNuevo) {
  const userSnap = await db.collection(PORTAL_USERS_COLLECTION).doc(uid).get();
  const reserva = userSnap.exists ? userSnap.data().reservaMonedasCheckout : null;
  const anteriorId = reserva && reserva.intentId ? String(reserva.intentId) : "";
  if (!anteriorId || anteriorId === intentIdNuevo) return null;
  const intentSnap = await db.collection(CHECKOUT_INTENTS_COLLECTION).doc(anteriorId).get();
  if (!intentSnap.exists || intentSnap.data().status !== "prepared") return null;
  const erpDb = getErpDb();
  if (!erpDb) return null;
  for (const coll of ["pedidos_web", "pedidos"]) {
    const snap = await erpDb.collection(coll).doc(anteriorId).get();
    if (snap.exists) return null;
  }
  return anteriorId;
}

// El TOTAL lo comprueba el servidor. Antes se revisaba el precio de cada línea,
// pero el monto que se cobraba (montoPendiente/montoTotal) era el que mandaba
// el navegador: editando la petición se pagaba S/1 por cualquier pedido. Ahora:
//   1. subtotal de los productos con precios del servidor (verificarPreciosYStock);
//   2. monedas: con el tope de cada marca (la mitad si no tiene) y contra el saldo real;
//   3. cupón: se revalida con el del usuario (calcularDescuentoCupon);
//   4. envío: misma regla que el checkout.
// Si lo que se va a cobrar queda por debajo, se rechaza.
//
// Las monedas del descuento se RESERVAN aquí, en la misma transacción
// (pasan a monedasEnEspera). Antes se congelaban después de crear el pedido,
// desde el navegador y sin comprobar el resultado: si esa llamada fallaba, el
// cliente se quedaba con el descuento y con las monedas.
exports.prepareCheckoutPayment = functions.https.onCall(async (data, context) => {
  if (esPrecalentamiento(data)) return precalentar();
  let mobile = null;
  if (data && data.mobileCheckout) {
    const uid = requireAuth(context);
    // Comprar sin cuenta desde la landing de un producto (como la web desde el 24/11, checkoutGuest.js): una sesión
    // anónima paga lo de la tienda, sin monedas, cupón, saldo de bienvenida ni creaciones o combos de Crear (son de una
    // cuenta). Las tarjetas guardadas ya las bloquea processCulqiPayment (puedeGuardarTarjetas).
    if (context.auth.token?.firebase?.sign_in_provider === 'anonymous') {
      const pedido = data.mobileCheckout;
      if (pedido.coins || pedido.couponCode || pedido.welcomeBalance
        || (Array.isArray(pedido.items) && pedido.items.some((item) => item && (item.designId || item.comboId)))) {
        throw new functions.https.HttpsError('failed-precondition', 'Inicia sesión para usar monedas, cupones o tus creaciones.');
      }
    }
    try {
      const key = mobileCheckout.identity(data.mobileCheckout, uid);
      const existing = await db.collection(CHECKOUT_INTENTS_COLLECTION).doc(key.id).get();
      if (existing.exists) {
        const intent = existing.data();
        if (intent.uid !== uid || intent.mobile?.requestHash !== key.hash) throw new functions.https.HttpsError('failed-precondition', 'Este intento pertenece a otros datos. Revisa tu pedido.');
        return mobileCheckoutResponse(key.id, intent);
      }
      if (process.env.MOBILE_CHECKOUT_ENABLED !== 'true' || !/^pk_(test|live)_/.test(process.env.CULQI_PUBLIC_KEY || '')) {
        throw new functions.https.HttpsError('unavailable', 'El pago móvil no está disponible por ahora.');
      }
      mobile = await mobileCheckout.build(data.mobileCheckout, uid, readMobileProducts, readMobileDesigns);
    } catch (error) { throw mobileCheckoutError(error); }
  }
  const orderPayload = mobile ? mobile.payload : data && data.orderPayload;
  if (!orderPayload || typeof orderPayload !== "object" || Array.isArray(orderPayload)) {
    throw new functions.https.HttpsError("invalid-argument", "Faltan los datos del checkout.");
  }
  // Las landings con pago propio (K-CHERO) se retiraron el 2026-10-19: un
  // navegador con la página vieja guardada no puede crear un pedido de landing.
  if (orderPayload.origen === "landing_page") {
    throw new functions.https.HttpsError("failed-precondition", "Esta página de compra ya no está disponible. Recarga la página.");
  }
  const intentId = checkoutOrderId(orderPayload);
  // El TOTAL del pedido.
  const amountPen = Number(orderPayload.montoTotal ?? orderPayload.montoPendiente ?? orderPayload.montoDeuda);
  if (!intentId || !Number.isFinite(amountPen) || amountPen <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "El checkout no tiene un código o monto válido.");
  }
  const uid = context.auth ? context.auth.uid : null;
  const invitadoWeb = !mobile && context.auth?.token?.firebase?.sign_in_provider === "anonymous";
  const invitado = invitadoWeb ? prepararInvitado(intentId, orderPayload) : null;
  const monedasPedidas = Math.max(0, Number(orderPayload.descuentoMonedas) || 0);
  if (invitado && (monedasPedidas || orderPayload.cuponCode || orderPayload.saldoBienvenida)) {
    throw new functions.https.HttpsError("failed-precondition", "Inicia sesión para usar beneficios de tu cuenta.");
  }
  if (monedasPedidas > 0 && !uid) {
    throw new functions.https.HttpsError("failed-precondition", "Inicia sesión para usar tus monedas.");
  }
  const cuponCode = orderPayload.cuponCode ? String(orderPayload.cuponCode) : "";
  const ref = db.collection(CHECKOUT_INTENTS_COLLECTION).doc(intentId);
  const userRef = uid ? db.collection(PORTAL_USERS_COLLECTION).doc(uid) : null;
  const anteriorId = uid ? await reservaCheckoutLiberable(uid, intentId) : null;
  const anteriorRef = anteriorId ? db.collection(CHECKOUT_INTENTS_COLLECTION).doc(anteriorId) : null;
  const referido = await referidoParaCheckout(data && data.referralId, uid, intentId);

  await db.runTransaction(async (t) => {
    // ── Lecturas (todas antes de la primera escritura) ──
    const current = await t.get(ref);
    if (current.exists) {
      const existing = current.data() || {};
      if (existing.uid && (!context.auth || existing.uid !== context.auth.uid)) {
        throw new functions.https.HttpsError("permission-denied", "La intención ya pertenece a otro usuario.");
      }
      // No entregar una segunda clave que no coincida con la huella ya guardada.
      if (invitado) throw new functions.https.HttpsError("already-exists", "Vuelve a preparar tu pedido.");
      if (mobile && existing.mobile?.requestHash !== mobile.key.hash) throw new functions.https.HttpsError('failed-precondition', 'El intento ya se preparó con otros datos.');
      return;
    }

    const { subtotal, topeMonedas } = await verificarPreciosYStock(orderPayload.productos, t);
    const userSnap = userRef ? await t.get(userRef) : null;
    const u = userSnap && userSnap.exists ? userSnap.data() : {};
    const anteriorSnap = anteriorRef ? await t.get(anteriorRef) : null;

    let descuentoCupon = 0;
    let envioGratis = false;
    let tipoCupon = "";
    let topeCupon = null;
    if (uid && cuponCode) {
      const encontrado = await buscarCupon(uid, cuponCode, t);
      const motivoCupon = motivoRechazo(encontrado && encontrado.cupon);
      // En la app el cupón se pide a propósito: si no sirve, se dice por qué (no se cobra sin descuento en silencio).
      if (motivoCupon && mobile) throw new functions.https.HttpsError("failed-precondition", motivoCupon);
      if (!motivoCupon) {
        // Los productos de catálogo se valoran con el catálogo (como al validar el
        // cupón en el carrito); los personalizados y las piezas de un combo, no.
        // Antes iban todos como personalizados: un cupón de una marca no
        // encontraba sus productos, descontaba 0 al pagar y el total no cuadraba.
        const items = Object.values(orderPayload.productos || {}).map((p) => ({
          productId: p && p.productoId, qty: p && p.cantidad, precio: p && p.precio,
          personalizado: Boolean(p && (p.personalizado || p.comboCrear)),
        }));
        // La base es el subtotal entero, como al validar el cupón (validarCuponSecure
        // con un carrito de catálogo): con la base rebajada por las monedas, un cupón
        // de % valía menos al pagar que al aplicarlo y el total no cuadraba. El tope
        // de monedas + cupón lo pone repartoTopeCupon.
        const calculo = await calcularDescuentoCupon(encontrado.cupon, {
          items,
          subtotal,
          subtotalProductos: subtotal,
        });
        envioGratis = envioGratis || calculo.envioGratis;
        descuentoCupon = calculo.envioGratis ? 0 : calculo.descuento;
        tipoCupon = encontrado.cupon.tipo || "";
        topeCupon = calculo.topeCupon;
      }
    }
    // Monedas + cupón no pasan el tope de la marca (checkoutTotals.repartoTopeCupon).
    const reparto = repartoTopeCupon({ topeMonedas, descuentoCupon, tipoCupon, envioGratis, topeCupon });
    descuentoCupon = reparto.descuentoCupon;

    // ── Semana de bienvenida (primeraCompra.js) ──
    // Sin monedas ni cupones; el saldo de bienvenida paga productos hasta el
    // tope de cada marca y nunca deja el pedido en S/ 0. Solo lee: lo que
    // escribe va con las demás escrituras (bienvenida.escribir).
    const envioGratisDesde = mobile ? 200 : ENVIO_GRATIS_DESDE;
    const envioPrevio = totalEsperadoCheckout({ subtotal, envioGratis, envioEstandar: ENVIO_ESTANDAR, envioGratisDesde }).envio;
    const bienvenida = await primeraCompra.revisarCheckout(t, {
      uid, intentId, orderPayload, subtotal, envio: envioPrevio,
      monedas: monedasPedidas, cupon: Boolean(cuponCode),
    });
    const saldoBienvenida = bienvenida.saldo;

    // ── Monedas ──
    const historial = Array.isArray(u.historialMonedasEspera) ? [...u.historialMonedasEspera] : [];
    let liberar = 0;
    if (anteriorSnap && anteriorSnap.exists && anteriorSnap.data().status === "prepared") {
      historial.forEach((e, i) => {
        if (e && e.status === "pending" && String(e.orderId) === anteriorId) {
          liberar += Number(e.amount) || 0;
          historial[i] = { ...e, status: "released", resolvedAt: new Date().toISOString(), motivo: "reemplazada" };
        }
      });
    }
    if (monedasPedidas > 0) {
      // El % de cada marca (Admin → Marcas); sin marca, la mitad.
      // Con cupón, lo que quede del tope después de él.
      const tope = reparto.maxMonedas;
      if (monedasPedidas > tope) {
        throw new functions.https.HttpsError("failed-precondition", descuentoCupon > 0
          ? `Con tu cupón puedes usar hasta ${tope} monedas en este pedido. Quita las monedas o el cupón y vuelve a intentar.`
          : `En este pedido puedes usar hasta ${tope} monedas. Recarga la página.`);
      }
      const disponibles = (Number(u.monedas) || 0) + liberar;
      if (disponibles < monedasPedidas) {
        throw new functions.https.HttpsError("failed-precondition",
          `Ya no tienes monedas suficientes para este descuento (tienes ${disponibles}). Recarga la página.`);
      }
    }

    // ── Total ──
    // El saldo de bienvenida descuenta productos igual que las monedas (en la
    // semana de bienvenida no hay monedas: nunca van juntos).
    const { envio, total: esperado } = totalEsperadoCheckout({
      subtotal, monedas: monedasPedidas + saldoBienvenida, descuentoCupon, envioGratis,
      envioEstandar: ENVIO_ESTANDAR, envioGratisDesde,
    });
    const unidades = Object.values(orderPayload.productos || {})
      .reduce((acc, p) => acc + Math.max(1, Number(p && p.cantidad) || 1), 0);
    const tolerancia = toleranciaCheckout(unidades);
    const montoTotal = Number(orderPayload.montoTotal);
    if (amountPen < esperado - tolerancia || (Number.isFinite(montoTotal) && montoTotal < esperado - tolerancia)) {
      console.warn(`prepareCheckoutPayment: total del cliente por debajo del esperado en ${intentId}`, {
        uid, amountPen, montoTotal, esperado, subtotal, monedasPedidas, descuentoCupon, envioGratis, envio,
      });
      throw new functions.https.HttpsError("failed-precondition",
        `El total de tu pedido no coincide con los precios actuales (S/ ${esperado.toFixed(2)}). ` +
        "Recarga la página e inténtalo de nuevo.");
    }
    // App con cupón: el total que manda es el de antes del descuento (el que valida mobileCheckout.build); se cobra el
    // que calculó el servidor con el cupón revalidado, nunca uno del celular.
    const cuponMovil = Boolean(mobile && cuponCode && (descuentoCupon > 0 || envioGratis));
    if (amountPen > esperado + tolerancia && !cuponMovil) {
      if (mobile) throw new functions.https.HttpsError('failed-precondition', 'El total cambió. Vuelve a revisar el pedido.');
      console.warn(`prepareCheckoutPayment: el cliente cobraría MÁS de lo esperado en ${intentId}`, {
        amountPen, esperado, subtotal, monedasPedidas, descuentoCupon, envioGratis,
      });
    }

    // Lo que se cobra ahora: el total. Nunca lo que diga el navegador.
    const montoCobro = cuponMovil ? esperado : amountPen;
    const cobro = { modalidad: "completo", cobroPen: pagos.redondear(montoCobro), saldoPen: 0 };

    // El pedido que se guarda es el del navegador SIN campos de pago (los pone el
    // servidor al confirmar el cobro) y con la cuenta real de quien compra. El
    // `referido` tampoco se acepta del navegador: lo pone el servidor si validó
    // el enlace (referidoParaCheckout).
    const { referido: _referidoDelCliente, saldoBienvenida: _saldoDelCliente, ...payloadCliente } = pagos.limpiarPayloadCliente(orderPayload);
    const payloadGuardado = {
      ...payloadCliente,
      ...(invitado ? { clienteCorreo: invitado.registro.email, compraInvitada: true } : {}),
      ...(referido ? { referido } : {}),
      ...(uid ? { userId: uid } : {}),
      ...(cuponMovil ? { montoTotal: cobro.cobroPen, costoEnvio: envio, descuentoCupon } : {}),
      // Lo puso el servidor tras revisarlo; el del navegador se descarta.
      ...(saldoBienvenida > 0 ? { saldoBienvenida } : {}),
      modalidadPago: cobro.modalidad,
      montoAdelanto: 0,
      montoPendiente: cobro.cobroPen,
    };
    // Lo que la app muestra antes de pagar: los totales del servidor, con el cupón.
    const mobileMeta = mobile && cuponMovil ? { ...mobile.meta, summary: { ...mobile.meta.summary,
      totals: { ...mobile.meta.summary.totals, shipping: envio, discount: descuentoCupon, couponCode: cuponCode, total: cobro.cobroPen } } } : mobile && mobile.meta;

    // ── Escrituras ──
    t.create(ref, {
      uid,
      ...(mobile ? { mobile: mobileMeta } : {}),
      ...(invitado ? { guest: invitado.registro } : {}),
      status: "prepared",
      amountPen: montoCobro,
      cobro,
      orderPayload: payloadGuardado,
      totalesServidor: { subtotal, monedas: monedasPedidas, descuentoCupon, envioGratis, envio, esperado, saldoBienvenida },
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    bienvenida.escribir(t);

    if (liberar > 0) {
      t.update(anteriorRef, { status: "reemplazada", reemplazadaPor: intentId, updatedAt: FieldValue.serverTimestamp() });
    }
    if (userRef && (monedasPedidas > 0 || liberar > 0)) {
      let saldo = (Number(u.monedas) || 0) + liberar;
      let activas = u.monedasActivas;
      const updates = {};
      if (monedasPedidas > 0) {
        const debit = applyDebit({ ...u, monedas: saldo }, monedasPedidas);
        saldo = debit.monedas;
        activas = debit.monedasActivas;
        historial.push({
          orderId: intentId, amount: monedasPedidas, status: "pending",
          date: new Date().toISOString(), origen: "checkout",
        });
        updates.reservaMonedasCheckout = { intentId, amount: monedasPedidas };
      } else {
        updates.reservaMonedasCheckout = FieldValue.delete();
      }
      t.update(userRef, {
        ...updates,
        monedas: saldo,
        ...(activas !== undefined && { monedasActivas: activas }),
        monedasEnEspera: Math.max(0, (Number(u.monedasEnEspera) || 0) - liberar + monedasPedidas),
        historialMonedasEspera: historial,
      });
    }
  });
  const guardada = await ref.get();
  const cobro = (guardada.exists && guardada.data().cobro) || null;
  if (mobile) return mobileCheckoutResponse(intentId, guardada.data());
  return { success: true, intentId, amountPen, cobro, ...(invitado ? { guestCode: invitado.clave } : {}) };
});

/**
 * Crea en pedidos_web el pedido de una intención YA COBRADA (lo llaman
 * processCulqiPayment, capturePaypalOrderSecure y culqiWebhook; el primero que
 * llega lo crea y los demás ven que ya está hecho).
 *
 * @param {object} p
 * @param {string} p.intentId
 * @param {object|null} p.context   null desde el webhook (no hay usuario).
 * @param {object} p.pago           { metodo, id, montoPen, moneda, montoUsd? } comprobado con la pasarela.
 * @param {object} [p.payment]      campos sueltos que ya usaban el ERP/la tienda
 *                                  (culqiChargeId, montoPagado, paypalOrderId…).
 */
// Cómo llega un pedido de Walá al formulario de validación del ERP. Canal: el de
// la tienda en su lista. Pagado online, no lo atendió nadie: vendedor "WALÁ" (está
// en la lista de vendedores del ERP). Por WhatsApp lo atiende una asesora, que
// elige vendedor y activador al validar.
const ERP_CANAL_WALA = "Tienda Virtual";
const ERP_VENDEDOR_WALA = "WALÁ";

// Marca del ERP según la marca del producto en Walá (tienda_brands): Walá es la
// tienda, no la marca. "Con Amor Geeks" → "Con Amor" (la de la lista del ERP que
// esté contenida en el nombre; la más larga si hay varias). Sin coincidencia,
// vacía: la elige quien valida.
async function marcaErpDelPedido(payload) {
  try {
    const productos = Object.values(payload.productos || {});
    const brandId = (productos.find((p) => p && p.brandId) || {}).brandId;
    if (!brandId) return "";
    const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();
    const [marcaWala, config] = await Promise.all([
      db.collection("tienda_brands").doc(String(brandId)).get(),
      getErpDb().collection("configuracion").doc("general").get(),
    ]);
    const nombre = norm(marcaWala.exists ? (marcaWala.get("name") || marcaWala.get("nombre")) : "");
    const marcasErp = config.exists && Array.isArray(config.get("marcas")) ? config.get("marcas") : [];
    if (!nombre) return "";
    return marcasErp
      .filter((m) => norm(m) && nombre.includes(norm(m)))
      .sort((a, b) => norm(b).length - norm(a).length)[0] || "";
  } catch (e) {
    console.warn("marcaErpDelPedido:", e.message);
    return "";
  }
}

// Prendas en el formato del inventario del ERP (inventarioPrendas: tipo, color,
// talla). La tienda mandaba un texto ("Casaca Naruto…/Naranja (L) x1") que el ERP
// partía mal y Diseño no dejaba guardar. Tipo: el del inventario cuyo nombre
// aparece en el del producto; color: el del inventario (con sinónimos). Lo que no
// coincide se manda tal cual y el ERP lo marca para corregir.
const cacheInventarioPrendas = { tipos: null, ts: 0 };
const SINONIMOS_COLOR_ERP = { naranja: "anaranjado" };
// Igual que normalizarValorInventario del ERP: sin tildes, minúsculas, solo letras y números.
const normInventario = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const palabrasNorm = (s) => ` ${String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

async function tiposInventarioPrendas() {
  if (cacheInventarioPrendas.tipos && Date.now() - cacheInventarioPrendas.ts < 10 * 60 * 1000) {
    return cacheInventarioPrendas.tipos;
  }
  const snap = await getErpDb().collection("inventarioPrendas").select("tipoPrenda", "type", "color").get();
  const tipos = new Map();
  snap.docs.forEach((d) => {
    const etiqueta = String(d.get("tipoPrenda") || d.get("type") || "").trim();
    const color = String(d.get("color") || "").trim();
    if (!etiqueta) return;
    const clave = normInventario(etiqueta);
    if (!tipos.has(clave)) tipos.set(clave, { etiqueta, colores: new Map() });
    if (color) tipos.get(clave).colores.set(normInventario(color), color);
  });
  cacheInventarioPrendas.tipos = tipos;
  cacheInventarioPrendas.ts = Date.now();
  return tipos;
}

async function prendasErpDelPedido(payload) {
  const productos = Object.values(payload.productos || {}).filter(Boolean);
  if (!productos.length) return null;
  let tipos = new Map();
  try {
    tipos = await tiposInventarioPrendas();
  } catch (e) {
    console.warn("prendasErpDelPedido: inventario no disponible:", e.message);
  }
  // Un recuadro "Por inventario" del ERP por PRENDA (tipo, color, talla,
  // cantidad): con eso Diseño valida, Cobranza revisa el stock y Preparación
  // lo descuenta, como en cualquier pedido de varias prendas.
  const fila = ({ nombre: texto, color: colorWala0, talla, cantidad, productoId }) => {
    const nombre = palabrasNorm(texto);
    let tipo = null;
    let posicion = Infinity;
    for (const t of tipos.values()) {
      const i = nombre.indexOf(palabrasNorm(t.etiqueta));
      if (i >= 0 && i < posicion) { posicion = i; tipo = t; }
    }
    const colorWala = String(colorWala0 || "").trim();
    const n = normInventario(colorWala);
    const color = (tipo && (tipo.colores.get(n) || tipo.colores.get(normInventario(SINONIMOS_COLOR_ERP[n])))) || colorWala;
    return {
      tipoPrenda: tipo ? tipo.etiqueta : "",
      color,
      talla: String(talla || "").trim(),
      cantidad: Number(cantidad) || 1,
      productoId: productoId || "",
    };
  };
  return productos.flatMap((p) => {
    // Combo de la tienda: una sola línea con sus piezas en subProductos. Cada
    // pieza es su propio recuadro (antes iba 1 recuadro sin talla ni color).
    const subs = p.esCombo && p.subProductos ? Object.values(p.subProductos).filter(Boolean) : [];
    if (subs.length) {
      return subs.map((sub) => fila({
        nombre: sub.producto, color: sub.color, talla: sub.talla, cantidad: p.cantidad, productoId: sub.productoId,
      }));
    }
    return [fila({
      nombre: nombrePrendaDeLinea(p), color: p.color, talla: p.talla, cantidad: p.cantidad, productoId: p.productoId,
    })];
  });
}

/**
 * El texto donde buscar el tipo de prenda. En Crear, el nombre de la línea
 * empieza con el que puso el cliente ("Mi polo favorito · Polera clásica") o
 * con el del combo ("Conjunto · Casaca, polo y jogger · Polo clásico (2 de 3)"):
 * buscar ahí elegía la primera prenda nombrada. Se usa la prenda de verdad.
 */
function nombrePrendaDeLinea(p) {
  if (p.prendaNombre) return p.prendaNombre;
  const nombre = String(p.producto || p.nombre || "");
  const esCrear = p.comboCrear || Array.isArray(p.vistasPersonalizadas) || p.colorPrenda;
  if (!esCrear || !nombre.includes(" · ")) return nombre;
  return nombre.slice(nombre.lastIndexOf(" · ") + 3).replace(/\s*\(\d+ de \d+\)\s*$/, "");
}

// Campos que el formulario del ERP lee con otro nombre: la marca (lista del ERP),
// la dirección de entrega en Lima/Callao (envioDireccionLima; la tienda manda
// envioDireccion y el ERP la mostraba vacía) y las prendas como lista.
// Las columnas "Pedido" del ERP leen productos[].nombre; la tienda lo manda en "producto".
function productosConNombreErp(productos) {
  if (!productos || typeof productos !== "object") return null;
  const conNombre = (p) => (p && !p.nombre && p.producto ? { ...p, nombre: p.producto } : p);
  return Array.isArray(productos)
    ? productos.map(conNombre)
    : Object.fromEntries(Object.entries(productos).map(([k, p]) => [k, conNombre(p)]));
}

// Ubicación en el formato del ERP: envioProvincia/clienteProvincia con el NOMBRE de
// la provincia (la tienda mandaba "Sí"/"No") y tipoEnvio ("delivery" = Lima
// Metropolitana y Callao; "agencia" = el resto), que el ERP usa para separar Lima de
// provincia en Cobranza y para habilitar. Sirve para el checkout nuevo (ya manda
// nombres) y para la landing y pedidos viejos (bandera + envioProvinciaNombre).
const esBanderaProvincia = (v) => /^(s[ií]|no)$/i.test(String(v || "").trim());

function ubicacionErpDelPedido(payload) {
  const departamento = String(payload.envioDepartamento || payload.clienteDepartamento || "").trim();
  const bandera = esBanderaProvincia(payload.envioProvincia) ? String(payload.envioProvincia).trim()
    : String(payload.envioEsProvincia || "").trim();
  const esProvincia = /^s[ií]$/i.test(bandera);
  let provincia = String(payload.envioProvinciaNombre
    || (esBanderaProvincia(payload.envioProvincia) ? "" : payload.envioProvincia) || "").trim();
  const dep = departamento.toLowerCase();
  if (dep === "callao") provincia = "Callao";
  else if (dep === "lima" && !esProvincia && (!provincia || provincia.toLowerCase() === "lima")) provincia = "Lima Metropolitana";
  const tipoEnvio = payload.tipoEnvio === "delivery" || payload.tipoEnvio === "agencia" ? payload.tipoEnvio
    : (dep === "callao" || (dep === "lima" && provincia === "Lima Metropolitana")) ? "delivery" : "agencia";
  const distrito = String(payload.envioDistrito || payload.clienteDistrito || "").trim();
  return {
    tipoEnvio,
    envioEsProvincia: tipoEnvio === "agencia" ? "Sí" : "No",
    ...(departamento ? { envioDepartamento: departamento } : {}),
    ...(provincia ? { envioProvincia: provincia } : {}),
    ...(esBanderaProvincia(payload.clienteProvincia) && provincia ? { clienteProvincia: provincia } : {}),
    ...(!payload.clienteDistritoReal && distrito ? { clienteDistritoReal: distrito } : {}),
  };
}

async function camposErpWala(payload) {
  const prendas = await prendasErpDelPedido(payload);
  const productos = productosConNombreErp(payload.productos);
  const ubicacion = ubicacionErpDelPedido(payload);
  return {
    ...(productos ? { productos } : {}),
    marca: payload.marca || await marcaErpDelPedido(payload),
    ...ubicacion,
    ...(ubicacion.tipoEnvio === "delivery" && payload.envioDireccion && !payload.envioDireccionLima
      ? { envioDireccionLima: payload.envioDireccion } : {}),
    ...(prendas ? { prendas, ...(typeof payload.prendas === "string" ? { prendasTexto: payload.prendas } : {}) } : {}),
  };
}

async function createPaidWebOrderFromIntent({ intentId, context, pago, payment = {} }) {
  const checkout = await readCheckoutIntent(intentId, context);
  const erpDb = getErpDb();
  if (!erpDb) throw new Error("ERP no disponible después del cobro.");
  const payload = checkout.orderPayload;
  const orderId = checkoutOrderId(payload) || checkout.id;
  const pagoId = String((pago && pago.id) || "");

  // 1) La intención queda pagada por ESTE cobro. Si ya la pagó otro cobro, es un
  // cobro duplicado: no se toca el pedido y queda para devolver el dinero.
  let yaCreado = false;
  let duplicadoDe = null;
  // El cupón de un pedido de la app se marca usado al registrar su cobro (en la web lo hace el navegador al final).
  const cuponMovil = checkout.intent && checkout.intent.mobile && checkout.intent.uid && payload.cuponCode ? payload.cuponCode : "";
  await db.runTransaction(async (t) => {
    const snap = await t.get(checkout.ref);
    const actual = snap.data() || {};
    const cupon = cuponMovil ? await buscarCupon(checkout.intent.uid, cuponMovil, t) : null;
    const pagoPrevio = actual.pago && actual.pago.id ? String(actual.pago.id) : "";
    if (actual.status === "paid_order_created" && pagoPrevio && pagoId && pagoPrevio !== pagoId) {
      duplicadoDe = pagoPrevio;
      return;
    }
    if (actual.status === "paid_order_created" && actual.pedidoCreado === true) {
      yaCreado = true;
      return;
    }
    if (cupon && cupon.cupon.status !== "used" && !cupon.cupon.orderId) {
      t.update(cupon.ref, { status: "used", orderId, descuentoAplicado: Number(payload.descuentoCupon) || 0, usadoAt: FieldValue.serverTimestamp() });
    }
    t.set(checkout.ref, {
      status: "paid_order_created",
      pedidoWebId: orderId,
      pago: { ...pago, registradoAt: new Date().toISOString() },
      pedidoCreado: false,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });
  if (duplicadoDe) {
    await registrarAnomaliaPago(`duplicado_${pagoId}`, {
      motivo: "cobro_duplicado", intentId: checkout.id, pedidoWebId: orderId,
      pagoId, pagoOriginal: duplicadoDe, metodo: pago.metodo, montoPen: pago.montoPen,
    });
    return orderId;
  }
  if (yaCreado) return orderId;

  // 2) El pedido, con el payload que validó el servidor y los montos del cobro.
  const total = Number(payload.montoTotal) || Number(checkout.intent.amountPen) || 0;
  const montos = pagos.montosPedidoPagado({ total, montoPagadoPen: pago.montoPen });
  const docRaw = payload.clienteNumeroDocumento || payload.dni || "";
  const docNorm = String(docRaw).trim().replace(/\s/g, "");
  const uid = checkout.intent.uid || null;
  const orderRef = erpDb.collection("pedidos_web").doc(orderId);
  // El pedido con su propia copia de los diseños (pedidoDisenos.js).
  const pedido = await congelarDisenos(payload, orderId, uid);
  const erpWala = await camposErpWala(pedido);
  await erpDb.runTransaction(async (t) => {
    const existing = await t.get(orderRef);
    t.set(orderRef, {
      ...pedido,
      ...(docNorm ? { dniRaw: docRaw, clienteNumeroDocumento: docNorm, dni: docNorm } : {}),
      ...(uid ? { userId: uid, buyerUid: uid } : {}),
      web: true,
      ...erpWala,
      canalVenta: ERP_CANAL_WALA,
      vendedor: ERP_VENDEDOR_WALA,
      activador: "",
      estadoValidacion: "pendiente",
      ...montos,
      metodoPago: pago.metodo,
      // Lo que el ERP necesita para validar sin adivinar: quién cobró, cuánto y
      // con qué id buscarlo en el panel de la pasarela.
      pagoOnline: {
        metodo: pago.metodo,
        id: pagoId,
        montoPen: pago.montoPen,
        moneda: pago.moneda || "PEN",
        ...(pago.montoUsd != null && { montoUsd: pago.montoUsd }),
        modalidad: (checkout.intent.cobro && checkout.intent.cobro.modalidad) || "completo",
        verificadoPor: "servidor",
        fecha: new Date().toISOString(),
      },
      ...payment,
      ...(existing.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
      updatedAt: FieldValue.serverTimestamp(),
      pagadoAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });

  // 3) Espejo wala_pedidos (lo que muestra "Mis pedidos"). Antes lo escribía el
  // navegador después del pago; ahora el servidor, junto con el pedido.
  await escribirEspejoPagado({ orderId, payload: pedido, uid, pago, montos });
  await marcarCreacionesDelPedido(db, payload, uid);
  await vincularCompraReferido(orderId, payload);
  await primeraCompra.alCrearPedido({ orderId, payload, uid, pagado: true });

  // 4) El cobro en Finanzas del ERP (adelanto pendiente de validar). Al aprobar el
  // pedido, el ERP lo enlaza con el número de pedido nuevo (origenPedidoWebId).
  await registrarMovimientoWeb({ orderId, payload, pago });

  await checkout.ref.set({ pedidoCreado: true, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return orderId;
}

// ── Terminar la compra por WhatsApp ──────────────────────────────────────────
// La solicitud entra a la cola de validación del ERP (pedidos_web) SIN pago: el
// ERP la valida a mano. Antes la escribía el navegador con el payload que
// quisiera (montos, `pagado: true`…); ahora sale de la intención que ya validó
// prepareCheckoutPayment (precios, monedas, cupón y envío del servidor).
exports.crearSolicitudWhatsappSecure = functions.https.onCall(async (data, context) => {
  if (esPrecalentamiento(data)) return precalentar();
  const checkout = await readCheckoutIntent(data && data.intentId, context);
  if (INTENCION_NO_COBRABLE.has(checkout.intent.status)) {
    throw new functions.https.HttpsError("failed-precondition",
      "Tus datos cambiaron o pasó demasiado tiempo. Recarga la página e inténtalo de nuevo.");
  }
  const erpDb = getErpDb();
  const payload = checkout.orderPayload;
  const orderId = checkoutOrderId(payload) || checkout.id;
  const orderRef = erpDb.collection("pedidos_web").doc(orderId);
  const docRaw = payload.clienteNumeroDocumento || payload.dni || "";
  const docNorm = String(docRaw).trim().replace(/\s/g, "");
  const marcaWhatsapp = {
    metodoPagoSeleccionado: "whatsapp",
    canalConfirmacion: "whatsapp",
    whatsappSolicitado: true,
    whatsappSolicitadoAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  const uid = checkout.intent.uid || null;
  // El pedido con su propia copia de los diseños (pedidoDisenos.js).
  const pedido = await congelarDisenos(payload, orderId, uid);
  const erpWala = await camposErpWala(pedido);
  let nuevo = false;
  await erpDb.runTransaction(async (t) => {
    const existing = await t.get(orderRef);
    if (existing.exists) {
      // Ya existe (se pagó online o ya se pidió por WhatsApp): solo se marca.
      t.set(orderRef, marcaWhatsapp, { merge: true });
      return;
    }
    nuevo = true;
    t.set(orderRef, {
      ...pedido,
      ...(docNorm ? { dniRaw: docRaw, clienteNumeroDocumento: docNorm, dni: docNorm } : {}),
      ...(checkout.intent.uid ? { userId: checkout.intent.uid, buyerUid: checkout.intent.uid } : {}),
      metodoPago: "whatsapp",
      ...erpWala,
      canalVenta: ERP_CANAL_WALA,
      vendedor: "",
      activador: "",
      web: true,
      estadoValidacion: "pendiente",
      pagado: false,
      ...marcaWhatsapp,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
  if (nuevo) {
    // Espejo para "Mis pedidos" (pendiente de pago), como lo hacía el navegador.
    try {
      const ref = erpDb.collection(WALA_ORDERS_COLLECTION).doc(sanearWalaDocId(payload.numeroPedido || orderId));
      const snap = await ref.get();
      if (!snap.exists) {
        await ref.set({
          numeroPedido: payload.numeroPedido || orderId,
          portalPseudoOrderId: payload.portalPseudoOrderId || payload.numeroPedido || orderId,
          pedidoWebId: orderId,
          buyerUid: checkout.intent.uid || null,
          ...(checkout.intent.guest ? { compraInvitada: true } : {}),
          dni: docNorm || null,
          dniRaw: docRaw || null,
          clienteNumeroDocumento: docNorm || null,
          clienteNombreCompleto: payload.clienteNombreCompleto || null,
          productos: pagos.resumirProductos(pedido.productos),
          ...(payload.giftDetails != null && { giftDetails: payload.giftDetails }),
          ...(payload.deliveryDate != null && { deliveryDate: payload.deliveryDate }),
          montoTotal: payload.montoTotal ?? null,
          moneda: "PEN",
          canalVenta: "Portal Web",
          web: true,
          estadoWala: "pendiente_pago",
          pagado: false,
          createdAt: FieldValue.serverTimestamp(),
          fuente: "wala-mirror",
        });
      }
    } catch (e) {
      console.warn(`crearSolicitudWhatsappSecure: espejo de ${orderId} no escrito:`, e.message);
    }
  }
  // El cupón de un pedido de la app se marca usado aquí (en la web lo canjea el navegador después con canjearCuponSecure).
  const cuponMovil = checkout.intent.mobile && uid && payload.cuponCode ? payload.cuponCode : "";
  if (cuponMovil) {
    await db.runTransaction(async (t) => {
      const cupon = await buscarCupon(uid, cuponMovil, t);
      if (cupon && cupon.cupon.status !== "used" && !cupon.cupon.orderId) {
        t.update(cupon.ref, { status: "used", orderId, descuentoAplicado: Number(payload.descuentoCupon) || 0, usadoAt: FieldValue.serverTimestamp() });
      }
    }).catch((e) => console.error(`crearSolicitudWhatsappSecure: no se marcó el cupón de ${orderId}:`, e));
  }
  await marcarCreacionesDelPedido(db, payload, uid);
  await vincularCompraReferido(orderId, payload);
  await primeraCompra.alCrearPedido({ orderId, payload, uid, pagado: false });
  await checkout.ref.set({ whatsappSolicitado: true, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { id: orderId };
});

async function escribirEspejoPagado({ orderId, payload, uid, pago, montos }) {
  try {
    const erpDb = getErpDb();
    const numeroPedido = payload.numeroPedido || orderId;
    const ref = erpDb.collection(WALA_ORDERS_COLLECTION).doc(sanearWalaDocId(numeroPedido));
    const snap = await ref.get();
    const docNorm = String(payload.clienteNumeroDocumento || payload.dni || "").trim().replace(/\s/g, "");
    const marca = {
      pagado: montos.pagado,
      estadoPago: montos.estadoPago,
      metodoPago: pago.metodo,
      montoPagado: pago.montoPen,
      pagadoAt: FieldValue.serverTimestamp(),
      estadoWalaUpdatedAt: FieldValue.serverTimestamp(),
    };
    const estado = snap.exists ? snap.data().estadoWala : null;
    if (snap.exists) {
      // No se retrocede un pedido que el ERP ya avanzó.
      await ref.set({ ...marca, ...(!estado || estado === "pendiente_pago" ? { estadoWala: "pagado" } : {}) }, { merge: true });
      return;
    }
    await ref.set({
      ...marca,
      numeroPedido,
      portalPseudoOrderId: payload.portalPseudoOrderId || numeroPedido,
      pedidoWebId: orderId,
      buyerUid: uid,
      ...(payload.compraInvitada ? { compraInvitada: true } : {}),
      dni: docNorm || null,
      dniRaw: payload.dniRaw || payload.clienteNumeroDocumento || payload.dni || null,
      clienteNumeroDocumento: docNorm || null,
      clienteNombreCompleto: payload.clienteNombreCompleto || payload.customerName || null,
      productos: pagos.resumirProductos(payload.productos),
      ...(payload.giftDetails != null && { giftDetails: payload.giftDetails }),
      ...(payload.deliveryDate != null && { deliveryDate: payload.deliveryDate }),
      montoTotal: payload.montoTotal ?? null,
      moneda: "PEN",
      canalVenta: "Portal Web",
      web: true,
      estadoWala: "pagado",
      createdAt: FieldValue.serverTimestamp(),
      fuente: "wala-mirror",
    });
  } catch (e) {
    // El pedido ya está en pedidos_web: el espejo es un extra.
    console.warn(`escribirEspejoPagado: no se pudo escribir el espejo de ${orderId}:`, e.message);
  }
}

// ── wala_pedidos: marca de pago en la FUENTE DE VERDAD de WALA (best-effort) ───
// wala_pedidos es la colección propia de WALA (espejo independiente del ERP) cuyo
// `estadoWala` es la fuente de verdad mostrada en el Portal. Cuando un pago se
// confirma (Culqi/PayPal), ADEMÁS de marcar pedidos_web como hoy, actualizamos el
// doc de wala_pedidos a estadoWala:"pagado". Es 100% ADITIVO e IDEMPOTENTE y va
// envuelto en try/catch: NUNCA debe hacer fallar el flujo de pago (el cobro ya
// ocurrió). Usa la MISMA instancia admin del ERP (getErpDb) que pedidos_web.
//
// Contrato del doc (ver src/services/walaOrders.js): doc id = sanearDocId(numeroPedido)
// || sanearDocId(pedidoWebId). Para localizarlo, como aquí solo tenemos el id del
// pedido (pedidoId / pseudoOrderId / numeroPedido, todos el mismo valor de negocio),
// consultamos por where("pedidoWebId","==",id) Y por where("numeroPedido","==",id),
// y actualizamos TODOS los match. Si no hay ninguno, no se falla (best-effort).
const WALA_ORDERS_COLLECTION = "wala_pedidos";

// Replica de sanearDocId de src/services/walaOrders.js (para construir el id estable).
function sanearWalaDocId(valor) {
  if (valor == null) return "";
  return String(valor)
    .trim()
    .replace(/[/\\#?[\].]/g, "-")
    .replace(/\s+/g, "-");
}

/**
 * Marca como pagado el/los doc(s) de wala_pedidos asociados a un pedido.
 * ADITIVO, IDEMPOTENTE y BEST-EFFORT: nunca lanza; ante cualquier error solo loguea.
 * NO recalcula montos: montoPagado es informativo (solo se escribe si se pasa).
 *
 * @param {object} params
 * @param {string|number} params.pedidoId   - id del pedido (pedidoWebId / numeroPedido / pseudoOrderId).
 * @param {string} [params.metodoPago]       - 'culqi' | 'paypal' (informativo).
 * @param {number} [params.montoPagado]       - monto cobrado ya calculado (informativo).
 */
async function marcarWalaPedidoPagado({ pedidoId, metodoPago, montoPagado } = {}) {
  try {
    if (pedidoId == null || pedidoId === "") return;
    const erpDb = getErpDb();
    if (!erpDb) {
      console.warn("marcarWalaPedidoPagado: ERP no disponible (getErpDb null); se omite wala_pedidos.");
      return;
    }
    const id = String(pedidoId);
    const coll = erpDb.collection(WALA_ORDERS_COLLECTION);

    // Campos de la marca de pago (mismo contrato que markWalaOrderPagado del cliente).
    const marca = {
      estadoWala: "pagado",
      pagado: true,
      pagadoAt: FieldValue.serverTimestamp(),
      estadoWalaUpdatedAt: FieldValue.serverTimestamp(),
    };
    if (metodoPago != null) marca.metodoPago = metodoPago;
    if (montoPagado != null) marca.montoPagado = montoPagado;

    // Localiza por pedidoWebId Y por numeroPedido (queries de una sola condición →
    // sin índice compuesto). Se deduplican los match por path para no escribir dos veces.
    const refs = new Map();
    for (const campo of ["pedidoWebId", "numeroPedido"]) {
      try {
        const snap = await coll.where(campo, "==", id).get();
        snap.forEach((d) => refs.set(d.ref.path, d.ref));
      } catch (e) {
        console.warn(`marcarWalaPedidoPagado: query por ${campo} falló:`, e.message);
      }
    }

    if (refs.size > 0) {
      // Actualiza todos los espejos encontrados (idempotente: set merge).
      for (const ref of refs.values()) {
        try {
          await ref.set(marca, { merge: true });
        } catch (e) {
          console.warn(`marcarWalaPedidoPagado: no se pudo marcar ${ref.path}:`, e.message);
        }
      }
      return;
    }

    // Fallback: no se halló por query. Intentamos por id estable saneado (= como lo
    // crea el espejo). Solo escribimos si el doc YA existe, para no fabricar espejos
    // huérfanos sin el resto de campos del pedido. setDoc{merge} mantiene idempotencia.
    const idSaneado = sanearWalaDocId(id);
    if (idSaneado) {
      try {
        const ref = coll.doc(idSaneado);
        const snap = await ref.get();
        if (snap.exists) {
          await ref.set(marca, { merge: true });
          return;
        }
      } catch (e) {
        console.warn("marcarWalaPedidoPagado: fallback por id saneado falló:", e.message);
      }
    }

    // Sin match: no se falla. El espejo puede no existir aún (best-effort); pedidos_web
    // ya quedó marcado y es la vía que el ERP recibe.
    console.warn(`marcarWalaPedidoPagado: no se encontró doc en wala_pedidos para pedido ${id}; se omite (best-effort).`);
  } catch (e) {
    // BEST-EFFORT total: jamás propagar (el cobro ya ocurrió).
    console.error("marcarWalaPedidoPagado: error inesperado (ignorado, pago ya confirmado):", e);
  }
}

const ERP_NOMBRE = [
  "clienteNombre",
  "clienteApellidos",
  "clienteNombreCompleto",
  "nombreCompleto",
  "customerName",
  "nombreCliente",
  "nombre",
];
const ERP_CORREO = ["clienteCorreo", "correo", "email", "correoElectronico"];
const ERP_TELEFONO1 = ["clienteContacto", "telefono1", "numero1", "phone", "telefono", "phone1"];

function getFirst(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const k of keys) {
    if (obj[k] != null && obj[k] !== "") return obj[k];
  }
  return undefined;
}

function extraerDatos(body) {
  if (!body || typeof body !== "object") {
    return { email: null, displayName: null, dni: null, phone: null, tipoDocumento: null };
  }
  const nombrePartes = [body.clienteNombre, body.clienteApellidos].filter(Boolean);
  const displayName =
    nombrePartes.length > 0 ? nombrePartes.join(" ") : getFirst(body, ERP_NOMBRE) || null;
  const emailRaw = getFirst(body, ERP_CORREO);
  const email =
    typeof emailRaw === "string" && emailRaw.trim()
      ? emailRaw.trim().toLowerCase()
      : null;
  const dniRaw = body.clienteNumeroDocumento ?? body.dni ?? body.documento;
  const dni =
    dniRaw != null && String(dniRaw).trim()
      ? String(dniRaw).trim().replace(/\s/g, "")
      : null;
  const phoneRaw = getFirst(body, ERP_TELEFONO1);
  const phone =
    phoneRaw != null && String(phoneRaw).trim()
      ? String(phoneRaw).replace(/\D/g, "")
      : null;
  const tipoDocumento =
    body.tipoDocumento != null && String(body.tipoDocumento).trim()
      ? String(body.tipoDocumento).trim()
      : null;
  return { email, displayName, dni, phone, tipoDocumento };
}

function isValidEmail(str) {
  if (typeof str !== "string" || !str.trim()) return false;
  const t = str.trim().toLowerCase();
  return t.includes("@") && t.length >= 5;
}

// H-03: la contraseña inicial ya NO es el DNI; se usa randomPassword() de economyLogic
// más un enlace de restablecimiento. El DNI se conserva solo como dato, no credencial.

/**
 * URL: https://<region>-<project>.cloudfunctions.net/ensureAccountFromOrder
 * Método: POST
 * Body (JSON): datos del pedido/cliente, p.ej.:
 *   { "email": "a@b.com", "nombreCliente": "Juan Pérez", "dni": "12345678", "phone": "999888777" }
 * También acepta: clienteCorreo, customerName, clienteNombre, clienteNumeroDocumento, clienteContacto, etc.
 *
 * Respuesta 200:
 *   { "created": true, "userId": "..." }  o  { "created": false, "existing": true }  o  { "created": false, "error": "..." }
 */
exports.ensureAccountFromOrder = functions.https.onRequest(async (req, res) => {
  // CORS: webhook server-to-server. NO se emite Access-Control-Allow-Origin: * (H-03);
  // solo se expone el origen del ERP si se configura ERP_ALLOWED_ORIGIN.
  const allowedOrigin = process.env.ERP_ALLOWED_ORIGIN;
  if (allowedOrigin) res.set("Access-Control-Allow-Origin", allowedOrigin);
  res.set("Vary", "Origin");

  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, X-Webhook-Signature");
    res.status(204).end();
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ error: "Método no permitido. Use POST." });
    return;
  }

  // Autenticación del webhook por HMAC-SHA256 (H-03). El ERP firma el body crudo con
  // ERP_WEBHOOK_SECRET y envía la firma hex en X-Webhook-Signature. Sin el secreto
  // configurado el webhook queda APAGADO: antes se permitía sin firma y cualquiera
  // podía crear cuentas con correos ajenos. Hoy no lo llama nadie (ni el ERP ni el
  // visor; el admin crea cuentas con accountFromOrder.js en el navegador).
  const webhookSecret = process.env.ERP_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.warn("ensureAccountFromOrder: ERP_WEBHOOK_SECRET no configurado; webhook apagado.");
    res.status(503).json({ created: false, error: "WEBHOOK_DISABLED" });
    return;
  }
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  const valid = verifyWebhookSignature(rawBody, req.get("X-Webhook-Signature"), webhookSecret);
  if (!valid) {
    console.warn("ensureAccountFromOrder: firma HMAC inválida o ausente.");
    res.status(401).json({ created: false, error: "INVALID_SIGNATURE" });
    return;
  }

  const body = typeof req.body === "object" ? req.body : {};
  if (body.compraInvitada || body.pedido?.compraInvitada || body.order?.compraInvitada) {
    res.status(200).json({ created: false, reason: "guest_checkout" });
    return;
  }
  const { email, displayName, dni, phone, tipoDocumento } = extraerDatos(body);

  if (!isValidEmail(email)) {
    res.status(400).json({ created: false, error: "NO_EMAIL" });
    return;
  }

  // H-03: el DNI ya no es obligatorio para crear la cuenta (no se usa como contraseña).

  try {
    let existingUser = null;
    try {
      existingUser = await auth.getUserByEmail(email);
    } catch (e) {
      if (e.code !== "auth/user-not-found") {
        throw e;
      }
    }

    if (existingUser) {
      res.status(200).json({ created: false, existing: true, userId: existingUser.uid });
      return;
    }

    const userRecord = await auth.createUser({
      email,
      password: randomPassword(), // H-03: aleatoria, nunca el DNI
      displayName: displayName || email,
    });
    const uid = userRecord.uid;

    await db.collection(PORTAL_USERS_COLLECTION).doc(uid).set(
      {
        email,
        displayName: displayName || email,
        dni: dni || null,
        phone: phone || null,
        tipoDocumento: tipoDocumento || null,
        accessSystem: "portal_clientes",
        accountOrigin: "erp_auto",
        createdForPortalClientes: true,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    // H-03: enlace para que el cliente DEFINA su propia contraseña. El ERP/portal lo
    // entrega por correo. (El envío del correo es responsabilidad del ERP o de una
    // extensión "Trigger Email"; aquí solo se genera el enlace.)
    let passwordSetupLink = null;
    try {
      passwordSetupLink = await auth.generatePasswordResetLink(email);
    } catch (linkErr) {
      console.warn("ensureAccountFromOrder: no se pudo generar el enlace de contraseña:", linkErr.message);
    }

    res.status(200).json({ created: true, userId: uid, passwordSetupLink });
  } catch (err) {
    console.error("ensureAccountFromOrder error:", err);
    const code = err.code || "";
    const msg = err.message || "";
    res.status(500).json({
      created: false,
      error: code ? `${code}: ${msg}` : msg,
    });
  }
});

/**
 * Cloud Function (Callable): Securely claim coins for an order.
 * Ensures the order exists, is completed, belongs to the user, and hasn't been claimed yet.
 */

function normalizeCoinText(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function normalizeCoinId(value) {
  return String(value ?? "").trim();
}

function normalizeCoinDni(value) {
  return String(value ?? "").replace(/\D/g, "").trim();
}

function uniqueCoinValues(values) {
  return [...new Set(
    values
      .map((v) => normalizeCoinId(v))
      .filter(Boolean)
  )];
}

function buildPedidoSearchIds(pedidoId) {
  const raw = normalizeCoinId(pedidoId);
  const sinHash = raw.replace(/^#/, "");
  const sinPrefijoPedido = sinHash.replace(/^pedido[:\s-]*/i, "");
  const sinCeros = sinPrefijoPedido.replace(/^0+/, "");

  return uniqueCoinValues([
    raw,
    sinHash,
    sinPrefijoPedido,
    sinCeros,
    sinCeros ? sinCeros.padStart(6, "0") : "",
  ]);
}

function getOrderDniCandidates(orderData) {
  return [
    orderData?.dni,
    orderData?.dniRaw,
    orderData?.clienteNumeroDocumento,
    orderData?.envioNumeroDocumento,
    orderData?.documento,
    orderData?.numeroDocumento,
    orderData?.customerDni,
  ]
    .map((v) => normalizeCoinDni(v))
    .filter(Boolean);
}

function getUserDniCandidates(userData) {
  return [
    userData?.dni,
    userData?.dniRaw,
    userData?.numeroDocumento,
    userData?.documento,
  ]
    .map((v) => normalizeCoinDni(v))
    .filter(Boolean);
}

function getOrderUidCandidates(orderData) {
  return [
    orderData?.userId,
    orderData?.buyerUid,
    orderData?.uid,
    orderData?.clienteUid,
    orderData?.portalUserId,
    orderData?.userUid,
  ]
    .map((v) => normalizeCoinId(v))
    .filter(Boolean);
}

function getOrderEstadoKey(orderData) {
  const estadoWala = normalizeCoinText(orderData?.estadoWala);
  const estadoGeneral = normalizeCoinText(orderData?.estadoGeneral);
  const estado = normalizeCoinText(orderData?.estado);
  const status = normalizeCoinText(orderData?.status);
  const estadoPago = normalizeCoinText(orderData?.estadoPago);

  if (estadoWala) return estadoWala;
  if (estadoGeneral) return estadoGeneral;
  if (estado) return estado;
  if (status) return status;
  if (estadoPago) return estadoPago;

  return "";
}

function isOrderCompletedForCoins(orderData) {
  const estadoWala = normalizeCoinText(orderData?.estadoWala);
  const estadoGeneral = normalizeCoinText(orderData?.estadoGeneral);
  const estado = normalizeCoinText(orderData?.estado);
  const status = normalizeCoinText(orderData?.status);

  const finalizados = new Set([
    "finalizado",
    "finalizados",
    "entregado",
    "entregados",
    "completado",
    "completados",
    "complete",
    "completed",
  ]);

  if (finalizados.has(estadoWala)) return true;
  if (finalizados.has(estadoGeneral)) return true;
  if (finalizados.has(estado)) return true;
  if (finalizados.has(status)) return true;

  return false;
}

function getCoinClaimIdsFromOrder(inputPedidoId, orderData, orderDocId) {
  return uniqueCoinValues([
    inputPedidoId,
    orderDocId,
    orderData?.id,
    orderData?.numeroPedido,
    orderData?.portalPseudoOrderId,
    orderData?.pedidoWebId,
  ]);
}

async function findOrderForCoinClaim(erpDb, pedidoId) {
  const searchIds = buildPedidoSearchIds(pedidoId);

  const collections = [
    "wala_pedidos",
    "pedidos_web",
    "pedidos",
  ];

  const fieldCandidates = [
    "numeroPedido",
    "portalPseudoOrderId",
    "pedidoWebId",
    "id",
  ];

  for (const coll of collections) {
    const ref = erpDb.collection(coll);

    for (const id of searchIds) {
      try {
        const snap = await ref.doc(id).get();

        if (snap.exists) {
          return {
            collection: coll,
            docId: snap.id,
            data: snap.data() || {},
          };
        }
      } catch (e) {
        console.warn(`secureClaimMonedas: fallo buscando doc ${coll}/${id}:`, e.message);
      }
    }

    for (const field of fieldCandidates) {
      for (const id of searchIds) {
        try {
          const snap = await ref.where(field, "==", id).limit(1).get();

          if (!snap.empty) {
            const docSnap = snap.docs[0];

            return {
              collection: coll,
              docId: docSnap.id,
              data: docSnap.data() || {},
            };
          }
        } catch (e) {
          console.warn(`secureClaimMonedas: fallo query ${coll}.${field} == ${id}:`, e.message);
        }
      }
    }
  }

  return null;
}

/**
 * Cloud Function (Callable): Securely claim coins for an order.
 * Valida pedido en WALA/ERP, confirma pertenencia y acredita monedas una sola vez.
 */
exports.secureClaimMonedas = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Debe estar autenticado para reclamar monedas."
    );
  }

  const pedidoId = normalizeCoinId(data && data.pedidoId);

  if (!pedidoId) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Se requiere el ID del pedido."
    );
  }

  const uid = context.auth.uid;
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);

  const amount = REWARD_COINS_PER_ORDER;

  const erpDb = getErpDb();

  if (!erpDb) {
    console.error("secureClaimMonedas: ERP_SERVICE_ACCOUNT no configurado; reclamo rechazado.");
    throw new functions.https.HttpsError(
      "failed-precondition",
      "La validación de pedidos no está disponible temporalmente. Intenta más tarde."
    );
  }

  const preUserDoc = await userRef.get();

  if (!preUserDoc.exists) {
    throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
  }

  const userData0 = preUserDoc.data() || {};

  const orderMatch = await findOrderForCoinClaim(erpDb, pedidoId);

  if (!orderMatch || !orderMatch.data) {
    throw new functions.https.HttpsError(
      "not-found",
      `Pedido no encontrado para reclamar monedas: ${pedidoId}.`
    );
  }

  const orderData = orderMatch.data;

  const userUid = normalizeCoinId(uid);
  const orderUids = getOrderUidCandidates(orderData);
  const ownsByUid = orderUids.includes(userUid);

  const userDnis = getUserDniCandidates(userData0);
  const orderDnis = getOrderDniCandidates(orderData);
  const ownsByDni = userDnis.some((dni) => orderDnis.includes(dni));

  if (!ownsByUid && !ownsByDni) {
    console.warn("secureClaimMonedas: pedido no pertenece al usuario", {
      uid,
      pedidoId,
      collection: orderMatch.collection,
      docId: orderMatch.docId,
      orderUids,
      userDnis,
      orderDnis,
    });

    throw new functions.https.HttpsError(
      "permission-denied",
      "Este pedido no le pertenece."
    );
  }

  if (!isOrderCompletedForCoins(orderData)) {
    console.warn("secureClaimMonedas: pedido aún no finalizado", {
      pedidoId,
      collection: orderMatch.collection,
      docId: orderMatch.docId,
      estadoDetectado: getOrderEstadoKey(orderData),
      estadoWala: orderData.estadoWala || null,
      estadoGeneral: orderData.estadoGeneral || null,
      estado: orderData.estado || null,
      status: orderData.status || null,
      pagado: orderData.pagado ?? null,
    });

    throw new functions.https.HttpsError(
      "failed-precondition",
      "El pedido aún no está finalizado o entregado."
    );
  }

  const claimIds = getCoinClaimIdsFromOrder(pedidoId, orderData, orderMatch.docId);
  const primaryClaimId = claimIds[0] || pedidoId;

  try {
    return await db.runTransaction(async (transaction) => {
      const userDoc = await transaction.get(userRef);

      if (!userDoc.exists) {
        throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      }

      const userData = userDoc.data() || {};

      const reclamadas = Array.isArray(userData.monedasReclamadas)
        ? userData.monedasReclamadas.map((id) => normalizeCoinId(id))
        : [];

      const alreadyClaimed = claimIds.some((id) => reclamadas.includes(id));

      if (alreadyClaimed) {
        throw new functions.https.HttpsError(
          "already-exists",
          "Las monedas de este pedido ya fueron reclamadas."
        );
      }

      const TTL_DAYS = 90;
      const now = new Date();

      const expirationDate = new Date(now);
      expirationDate.setDate(expirationDate.getDate() + TTL_DAYS);
      expirationDate.setHours(23, 59, 59, 999);

      const expiresAtIso = expirationDate.toISOString();

      const monedasActivas = Array.isArray(userData.monedasActivas)
        ? userData.monedasActivas.map((batch) => ({ ...batch }))
        : [];

      const existingBatchIndex = monedasActivas.findIndex((batch) => {
        return batch && batch.expiresAt === expiresAtIso;
      });

      if (existingBatchIndex >= 0) {
        monedasActivas[existingBatchIndex].amount =
          Number(monedasActivas[existingBatchIndex].amount || 0) + amount;
      } else {
        monedasActivas.push({
          amount,
          expiresAt: expiresAtIso,
          source: "pedido_" + primaryClaimId,
          createdAt: now.toISOString(),
        });
      }

      const currentMonedas = Number(userData.monedas || 0);
      const newBalance = currentMonedas + amount;

      // Comprar también sube de nivel: +20 XP por pedido entregado.
      const nivel = sumarXp(transaction, uid, userData, niveles.XP_PEDIDO);
      transaction.update(userRef, {
        monedas: newBalance,
        monedasActivas,
        monedasReclamadas: FieldValue.arrayUnion(...claimIds),
        ...nivel.campos,
      });

      writeLedger(transaction, uid, {
        type: "earn",
        amount,
        source: "pedido_" + primaryClaimId,
        balanceAfter: newBalance,
      });

      return {
        success: true,
        earned: amount,
        nuevasMonedas: newBalance,
        monedasActivas,
        pedidoId: primaryClaimId,
        claimIds,
        orderCollection: orderMatch.collection,
        orderDocId: orderMatch.docId,
        subioDeNivel: nivel.subio,
      };
    });
  } catch (error) {
    if (error instanceof functions.https.HttpsError) throw error;

    console.error("secureClaimMonedas error:", error);

    throw new functions.https.HttpsError(
      "internal",
      error.message || "Error al procesar el reclamo."
    );
  }
});


/**
 * Cron Job mensual: pone las monedas a 0 el último día de cada mes a las 23:59.
 *
 * Antes vaciaba `kapiCoins`, que no descontaba nada en el checkout: lo que
 * caducaba era el contador equivocado y las `monedas` de verdad (las que valen
 * S/1 cada una) se acumulaban indefinidamente. Ahora caduca el saldo real.
 *
 * NO toca `monedasEnEspera`: esas ya están comprometidas en pedidos que aún no
 * se han cobrado, y borrarlas dejaría pedidos con un descuento aplicado que el
 * cliente ya no tiene.
 */
// El cron corria en UTC (por defecto), asi que las 23:59 caian a las 18:59 de Lima:
// las monedas se borraban 5 horas antes de lo que promete la notificacion ("HOY a
// medianoche"). Se fija la zona y TODA la aritmetica de fechas pasa a hora de Lima.
exports.resetKapiCoins = onSchedule(
  { schedule: "59 23 28-31 * *", timeZone: "America/Lima" },
  async (event) => {
  // Asegurarnos de que hoy es realmente el último día del mes
  // (ya que el cron se corre del 28 al 31)
  const today = limaNow();
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
  if (tomorrow.getUTCDate() !== 1) {
    // No es el último día del mes, ignorar
    console.log("Not the last day of the month, skipping coin reset.");
    return;
  }

  console.log("Running monthly coin reset...");

  try {
    const usersSnapshot = await db.collection(PORTAL_USERS_COLLECTION)
      .where("monedas", ">", 0)
      .get();

    if (usersSnapshot.empty) {
      console.log("No users with monedas > 0 found.");
      return;
    }

    // 'today' ya viene desplazado a Lima: hay que leerlo en UTC para no volver
    // a introducir el huso del servidor en la clave del mes.
    const currentMonthStr = `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, '0')}`;

    let totalUnspent = 0;
    const docs = usersSnapshot.docs;

    // Un batch admite 500 escrituras. Con la tienda creciendo, un solo batch
    // reventaria en silencio y dejaria a media tienda con el saldo intacto.
    // Semana de bienvenida (primeraCompra.js): sus monedas estuvieron en pausa;
    // no se borran en la fase ni en los días siguientes.
    const configBienvenida = await primeraCompra.leerConfig({ fresca: true });
    const ahoraMs = Date.now();
    const protegidos = new Set();
    for (let i = 0; i < docs.length; i += 300) {
      const refs = docs.slice(i, i + 300).map((d) => primeraCompra.estadoRef(d.id));
      const snaps = await db.getAll(...refs);
      snaps.forEach((s) => {
        if (s.exists && primeraCompraLogic.protegidoDelReinicio(s.data(), ahoraMs, configBienvenida)) {
          protegidos.add(s.ref.parent.parent.id);
        }
      });
    }
    if (protegidos.size) console.log(`resetKapiCoins: ${protegidos.size} cuentas en su semana de bienvenida no se reinician.`);

    const TAMANO_LOTE = 400;
    for (let i = 0; i < docs.length; i += TAMANO_LOTE) {
      const batch = db.batch();
      for (const doc of docs.slice(i, i + TAMANO_LOTE)) {
        if (protegidos.has(doc.id)) continue;
        totalUnspent += Number(doc.data().monedas) || 0;
        batch.update(doc.ref, {
          monedas: 0,
          // Lotes con caducidad de un sistema que nunca llegó a leerse; se dejan
          // vacíos para que no queden restos que confundan.
          monedasActivas: [],
        });
      }
      await batch.commit();
    }

    await db.collection("analytics_kapi").doc(currentMonthStr).set({
      month: currentMonthStr,
      totalUnspentCoins: totalUnspent,
      usersAffected: docs.length,
      timestamp: FieldValue.serverTimestamp(),
    }, { merge: true });

    console.log(`Successfully reset monedas for ${docs.length} users. Total unspent: ${totalUnspent}`);

  } catch (error) {
    console.error("Error resetting monedas:", error);
  }
});

/**
 * Cron Job diario: Notifica a los usuarios 14 días antes de su cumpleaños
 * para que compartan su Wishlist. Se ejecuta a las 9:00 AM.
 */
exports.notifyWishlistBirthdays = onSchedule("0 9 * * *", async (event) => {
  console.log("Running daily birthday wishlist notification...");

  try {
    // Calcular la fecha objetivo: hoy + 14 días
    const targetDate = new Date();
    targetDate.setDate(targetDate.getDate() + 14);

    // Extraer mes y día en formato MM-DD
    const targetMonth = String(targetDate.getMonth() + 1).padStart(2, '0');
    const targetDay = String(targetDate.getDate()).padStart(2, '0');
    const targetSuffix = `-${targetMonth}-${targetDay}`;

    // Obtener todos los usuarios (idealmente indexados, o se filtra en memoria si no son muchos)
    // Para bases de datos grandes, sería mejor guardar birthMonthDay como un campo aparte.
    const usersSnapshot = await db.collection(PORTAL_USERS_COLLECTION).get();

    if (usersSnapshot.empty) {
      console.log("No users found.");
      return;
    }

    let notifiedCount = 0;
    const batch = db.batch();

    for (const doc of usersSnapshot.docs) {
      const data = doc.data();
      if (!data.birthDate) continue; // Formato esperado: YYYY-MM-DD o similar

      if (data.birthDate.endsWith(targetSuffix)) {
        // Verificar si tiene una wishlist
        const wishlistRef = db.collection('wishlists').doc(doc.id);
        const wishlistSnap = await wishlistRef.get();

        if (wishlistSnap.exists) {
          const items = wishlistSnap.data().items || [];
          if (items.length > 0) {
            // Generar notificación in-app
            const notifRef = db.collection(`users/${doc.id}/notifications`).doc();
            batch.set(notifRef, {
              title: '¡Tu cumpleaños se acerca! 🎂',
              body: 'Faltan 14 días para tu cumpleaños. ¡Comparte tu lista de deseos para que tus amigos sepan exactamente qué regalarte!',
              createdAt: new Date().toISOString(),
              read: false,
              type: 'wishlist_birthday_reminder'
            });
            notifiedCount++;
          }
        }
      }
    }

    if (notifiedCount > 0) {
      await batch.commit();
      console.log(`Successfully notified ${notifiedCount} users for upcoming birthdays.`);
    } else {
      console.log("No users match the 14-day birthday criteria with active wishlists.");
    }

  } catch (error) {
    console.error("Error in notifyWishlistBirthdays:", error);
  }
});

// ====== RETOS SEMANALES ======

/**
 * Cron Job: Se ejecuta cada lunes a las 00:00 (Zona horaria America/Lima).
 * Rota el reto semanal seleccionando uno de los retos disponibles en la colección "weeklyChallenges".
 */
exports.rotateWeeklyChallenge = onSchedule({
  schedule: "0 0 * * 1",
  timeZone: "America/Lima"
}, async (event) => {
  try {
    // El reto que activó el admin dura sus 7 días: el lunes no se pisa (antes
    // la rotación lo reemplazaba aunque lo hubieran activado el domingo).
    const actual = await db.collection("globals").doc("activeChallenge").get();
    const a = actual.exists ? actual.data() || {} : {};
    if (a.manual === true && a.expiresAt && Date.parse(a.expiresAt) > Date.now()) {
      console.log("Reto activado por el admin hasta", a.expiresAt, "- no se rota.");
      return;
    }

    const challengesSnap = await db.collection("weeklyChallenges").get();
    if (challengesSnap.empty) {
      console.log("No hay retos disponibles para rotar.");
      return;
    }

    // Convertir a array
    const challenges = [];
    challengesSnap.forEach(doc => challenges.push({ id: doc.id, ...doc.data() }));

    // Seleccionar uno al azar
    const randomIndex = Math.floor(Math.random() * challenges.length);
    const selectedChallenge = challenges[randomIndex];

    // Actualizar o crear el documento global 'activeChallenge'
    await db.collection("globals").doc("activeChallenge").set({
      challengeId: selectedChallenge.id,
      title: selectedChallenge.title,
      description: selectedChallenge.description,
      actionType: selectedChallenge.actionType,
      goal: selectedChallenge.goal,
      rewardCoins: selectedChallenge.rewardCoins,
      rewardType: selectedChallenge.rewardType || "main", // "main" o "kapi_double_3d"
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    });

    console.log("Reto semanal rotado exitosamente:", selectedChallenge.title);
  } catch (err) {
    console.error("Error al rotar reto semanal:", err);
  }
});

/**
 * Callable Function: Enviar evidencia manual para el reto (ej. link a story, foto)
 */
exports.submitChallengeEvidence = functions.https.onCall(async (data, context) => {
  // Una cuenta de verdad (no la sesión anónima), un enlace http(s) y el reto
  // activo de esta semana: antes se aceptaba cualquier texto para cualquier reto.
  const uid = requireCuentaReal(context);
  const { evidenceUrl, challengeId, evidenceType } = data || {};
  const url = String(evidenceUrl || "").trim();
  if (!url || !challengeId) {
    throw new functions.https.HttpsError("invalid-argument", "Faltan datos de la evidencia.");
  }
  if (url.length > 1000 || !/^https?:\/\/\S+$/i.test(url)) {
    throw new functions.https.HttpsError("invalid-argument", "Pega un enlace que empiece con https://");
  }
  const activoSnap = await db.collection("globals").doc("activeChallenge").get();
  const activo = activoSnap.exists ? activoSnap.data() || {} : null;
  if (!activo || activo.challengeId !== challengeId || (activo.expiresAt && Date.parse(activo.expiresAt) < Date.now())) {
    throw new functions.https.HttpsError("failed-precondition", "Ese reto ya no está activo.");
  }

  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const userDoc = await userRef.get();
  const userName = userDoc.exists ? userDoc.data().displayName : "Usuario";

  await db.collection("challengeEvidences").add({
    userId: uid,
    userName: userName,
    challengeId,
    evidenceUrl: url,
    evidenceType: evidenceType || "image",
    status: "pending",
    submittedAt: FieldValue.serverTimestamp()
  });

  return { success: true };
});

/**
 * Callable Function (Admin Solo): Aprobar o rechazar evidencia
 */
exports.approveChallengeEvidence = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Debe estar autenticado.");
  }
  // Antes no se comprobaba que fuera admin y el monto (rewardCoins/rewardType)
  // llegaba del navegador: cualquiera podía aprobarse su propia evidencia por la
  // cantidad que quisiera. Ahora solo admin, y el premio sale del reto.
  if (!(await callerIsAdmin(context, ["premios"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo administradores.");
  }

  const { evidenceId, action } = data || {}; // action: 'approve' | 'reject'
  if (!evidenceId || (action !== "approve" && action !== "reject")) {
    throw new functions.https.HttpsError("invalid-argument", "Faltan datos.");
  }

  const evidenceRef = db.collection("challengeEvidences").doc(evidenceId);

  // Firestore exige todas las lecturas antes de la primera escritura de la
  // transacción. Antes se leía el usuario DESPUÉS de marcar la evidencia y toda
  // aprobación fallaba con "internal".
  const resultado = await db.runTransaction(async (transaction) => {
    const evidenceDoc = await transaction.get(evidenceRef);
    if (!evidenceDoc.exists) {
      throw new functions.https.HttpsError("not-found", "Evidencia no encontrada.");
    }
    const evData = evidenceDoc.data();
    if (evData.status !== "pending") {
      throw new functions.https.HttpsError("failed-precondition", "La evidencia ya fue procesada.");
    }

    let userDoc = null;
    let reto = null;
    const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(evData.userId);
    if (action === "approve") {
      userDoc = await transaction.get(userRef);
      const retoDoc = evData.challengeId
        ? await transaction.get(db.collection("weeklyChallenges").doc(String(evData.challengeId)))
        : null;
      reto = retoDoc && retoDoc.exists ? retoDoc.data() : null;
      if (!reto) {
        throw new functions.https.HttpsError("not-found", "El reto de esta evidencia ya no existe.");
      }
    }

    transaction.update(evidenceRef, {
      status: action === "approve" ? "approved" : "rejected",
      processedAt: FieldValue.serverTimestamp(),
      processedBy: context.auth.uid
    });

    if (action !== "approve" || !userDoc || !userDoc.exists) return { reward: 0 };

    const userData = userDoc.data();
    // Un reto se paga una sola vez por usuario: ni dos evidencias del mismo
    // reto ni evidencia + progreso automático (recordChallengeEventSecure).
    const yaAprobado = (userData.challengeEvidencesApproved || []).includes(evData.challengeId);
    const progreso = userData.weeklyChallengeProgress || {};
    const yaCompletado = progreso.challengeId === evData.challengeId && progreso.completed;
    if (yaAprobado || yaCompletado) return { reward: 0, yaPagado: true };

    const updates = {
      challengeEvidencesApproved: FieldValue.arrayUnion(evData.challengeId)
    };
    let reward = 0;
    if ((reto.rewardType || "main") === "kapi_double_3d") {
      updates.activeMultiplier = "kapi_double_3d";
      updates.multiplierExpiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    } else {
      reward = Math.max(0, Math.floor(Number(reto.rewardCoins) || 0));
      if (reward > 0) updates.monedas = (Number(userData.monedas) || 0) + reward;
    }
    transaction.set(userRef, updates, { merge: true });
    if (reward > 0) {
      writeLedger(transaction, evData.userId, {
        type: "earn",
        amount: reward,
        source: "reto_manual_" + evData.challengeId,
        balanceAfter: updates.monedas,
      });
    }
    return { reward };
  });

  return { success: true, ...resultado };
});

// ════════════════════════════════════════════════════════════════════════════
// COBROS CON CULQI
// ────────────────────────────────────────────────────────────────────────────
// Qué se cobra y cuánto lo decide SIEMPRE el servidor. El navegador solo dice
// qué quiere pagar (una intención de checkout, el saldo de un pedido, un enlace
// de pago o un ticket de sorteo) y entrega el token de la tarjeta. Si el monto
// que muestra la ventana de Culqi no es el del servidor, no se cobra: antes se
// cobraba el del navegador cuando no se encontraba el pedido, cuando la moneda
// no era PEN o cuando fallaba la lectura, y después se marcaba pagado igual.
// ════════════════════════════════════════════════════════════════════════════

const CULQI_API = "https://api.culqi.com/v2";

const formatoSoles = (centimos) => `S/ ${(Number(centimos) / 100).toFixed(2)}`;

async function culqiApi(secretKey, ruta, { method = "GET", body } = {}) {
  const resp = await fetch(`${CULQI_API}${ruta}`, {
    method,
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${secretKey}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, json };
}

// ── Tarjetas guardadas (ver tarjetasGuardadas.js) ────────────────────────────
const refTarjetas = (uid) => db.collection("culqiCharges").doc(tarjetas.docTarjetas(uid));

// El cliente de Culqi de esta cuenta: uno por cuenta, se crea al guardar la primera tarjeta.
async function clienteCulqiDe({ uid, email, secretKey }) {
  const ref = refTarjetas(uid);
  const snap = await ref.get();
  if (snap.exists && snap.data().culqiCustomerId) return snap.data().culqiCustomerId;
  const perfilSnap = await db.collection(PORTAL_USERS_COLLECTION).doc(uid).get();
  const perfil = perfilSnap.exists ? perfilSnap.data() || {} : {};
  const nombre = String(perfil.displayName || perfil.nombre || "").trim().split(/\s+/).filter(Boolean);
  const telefono = String(perfil.phone || "").replace(/\D/g, "").slice(-9);
  const r = await culqiApi(secretKey, "/customers", {
    method: "POST",
    body: {
      first_name: (nombre[0] || "Cliente").slice(0, 50),
      last_name: (nombre.slice(1).join(" ") || "Wala").slice(0, 50),
      email,
      address: "Lima",
      address_city: "Lima",
      country_code: "PE",
      phone_number: telefono.length === 9 ? telefono : "999999999",
    },
  });
  let id = r.ok && r.json.id ? String(r.json.id) : "";
  if (!id) {
    // Culqi no repite correos: si ya tiene un cliente con este (el de la
    // suscripción de sorteos, por ejemplo), se usa ese.
    const b = await culqiApi(secretKey, `/customers?email=${encodeURIComponent(email)}&limit=1`);
    const lista = b.ok && Array.isArray(b.json.data) ? b.json.data : [];
    id = lista[0] && lista[0].id ? String(lista[0].id) : "";
  }
  if (!id) {
    console.error("clienteCulqiDe: Culqi rechazó el cliente:", r.status, r.json);
    throw new functions.https.HttpsError("internal", "No pudimos guardar tu tarjeta. Paga sin guardarla.");
  }
  await ref.set({ uid, culqiCustomerId: id, email, actualizadoAt: FieldValue.serverTimestamp() }, { merge: true });
  return id;
}

// Guarda la tarjeta del token en Culqi. Devuelve { culqiCardId, tarjeta }, o
// { omitida } cuando no hace falta (ya estaba, o se llegó al máximo): entonces
// se cobra con el token, como siempre. Si Culqi no la guarda, lanza: el token
// pudo quedar usado y se paga desde el principio.
async function guardarTarjetaCulqi({ uid, email, tokenId, secretKey }) {
  const col = refTarjetas(uid).collection("guardadas");
  const guardadas = (await col.get()).docs.map((d) => d.data());
  if (guardadas.length >= tarjetas.MAX_TARJETAS) return { omitida: "maximo" };
  const tk = await culqiApi(secretKey, `/tokens/${encodeURIComponent(tokenId)}`);
  if (tk.ok && tarjetas.yaGuardada(guardadas, tarjetas.datosDeTarjeta({ source: tk.json }))) return { omitida: "repetida" };
  const customerId = await clienteCulqiDe({ uid, email, secretKey });
  const r = await culqiApi(secretKey, "/cards", { method: "POST", body: { customer_id: customerId, token_id: tokenId } });
  if (!tarjetas.esTarjetaCulqi(r.json)) {
    console.error("guardarTarjetaCulqi: Culqi no guardó la tarjeta:", r.status, r.json);
    throw new functions.https.HttpsError("failed-precondition", r.ok
      ? "Tu banco pide una verificación adicional para guardar la tarjeta. Vuelve a pagar sin marcar «Guardar esta tarjeta»."
      : `${r.json.user_message || "No pudimos guardar tu tarjeta."} No se te cobró nada.`);
  }
  const tarjeta = tarjetas.datosDeTarjeta(r.json);
  await col.doc(tarjeta.culqiCardId).set({ ...tarjeta, culqiCustomerId: customerId, creadaAt: FieldValue.serverTimestamp() });
  return { culqiCardId: tarjeta.culqiCardId, tarjeta };
}

// Saldo de un pedido, para pagarlo desde "Mis pedidos". Solo pedidos que ya
// validó el ERP (pedidos) o que creó el servidor tras un pago online (pedidos_web
// con pagoOnline: una landing con adelanto). Las solicitudes que arma el
// navegador (WhatsApp) las valida primero el ERP: su monto lo puso el cliente.
async function objetivoSaldoPedido(pedidoId) {
  const erpDb = getErpDb();
  const id = String(pedidoId);
  let snap = await erpDb.collection("pedidos").doc(id).get();
  let coleccion = "pedidos";
  if (!snap.exists) {
    const web = await erpDb.collection("pedidos_web").doc(id).get();
    const pagoOnline = web.exists ? web.data().pagoOnline : null;
    if (!pagoOnline || pagoOnline.verificadoPor !== "servidor") {
      throw new functions.https.HttpsError("failed-precondition",
        "Este pedido todavía no se puede pagar en línea. Escríbenos por WhatsApp para completarlo.");
    }
    snap = web;
    coleccion = "pedidos_web";
  }
  const pedido = snap.data() || {};
  if (pedido.deletedAt || pedido.estadoGeneral === "Anulado") {
    throw new functions.https.HttpsError("failed-precondition", "Este pedido está anulado.");
  }
  // `pedidos`: el saldo como lo calcula la cobranza del ERP (con añadidos,
  // complementos y el delivery que va con el restante). montoPendiente puede estar
  // desactualizado: el ERP lo recalcula recién al guardar.
  const saldo = coleccion === "pedidos"
    ? erpCobranza.saldoCobrableOnline(pedido)
    : Number(pedido.montoPendiente ?? pedido.montoDeuda);
  if (!Number.isFinite(saldo) || saldo <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "Este pedido no tiene saldo pendiente.");
  }
  return {
    tipo: "saldo",
    clave: `saldo:${coleccion}/${id}`,
    coleccion,
    pedidoId: id,
    montoCentimos: pagos.aCentimos(saldo),
    moneda: "PEN",
  };
}

async function objetivoEnlace(enlaceId) {
  const snap = await db.collection("enlaces_pago").doc(enlaceId).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "El enlace de pago no existe.");
  const enlace = snap.data() || {};
  if (enlace.estado === "pagado") {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace ya fue pagado.");
  }
  if (enlace.estado && enlace.estado !== "pendiente") {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace ya no está disponible.");
  }
  if (pagos.enlaceVencido(enlace)) {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace venció. Pide uno nuevo por el chat.");
  }
  const moneda = String(enlace.moneda || "USD").toUpperCase();
  const monto = Number(enlace.monto ?? enlace.montoPEN);
  if (!Number.isFinite(monto) || monto <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "El enlace no tiene un monto válido.");
  }
  return { tipo: "enlace", clave: `enlace:${enlaceId}`, enlaceId, montoCentimos: pagos.aCentimos(monto), moneda };
}

// ── Pagos online en la cobranza y en Finanzas del ERP ────────────────────────
// Un pago online queda en el ERP como uno que registra cobranza: una entrada en
// cobranza.historialPagos y un movimiento en fp_transactions (pendiente de
// validar). Antes solo se marcaba `montoPendiente: 0`: el ERP calcula la deuda
// con su historial y la recalcula al guardar, así que la deuda volvía y el
// ingreso no llegaba a Finanzas. Reglas en ./erpCobranzaLogic.js.
const FP_TRANSACTIONS_COLLECTION = "fp_transactions";
const { txIdPagoOnline } = erpCobranza;

// La constancia del cobro como comprobante del pago (./constanciaPago.js). El
// pago ya quedó registrado: si esto falla no se deshace nada, queda en
// pagos_anomalias y el siguiente aviso del mismo cobro (webhook) lo reintenta.
async function constanciaDelPago({ coleccion, pedidoId, pago }) {
  try {
    await constancia.asegurarConstancia({
      db: getErpDb(), bucket: admin.storage().bucket(), FieldValue, coleccion, pedidoId, pago,
      txId: txIdPagoOnline(coleccion, pedidoId, pago.metodo, pago.id),
    });
  } catch (e) {
    console.error(`constanciaDelPago: sin constancia para ${coleccion}/${pedidoId} (${pago.metodo} ${pago.id}):`, e);
    await registrarAnomaliaPago(`constancia_${pago.metodo}_${pago.id}`, {
      motivo: "constancia_no_generada", coleccion, pedidoId: String(pedidoId), metodo: pago.metodo,
      pagoId: String(pago.id), error: String(e.message || e),
    });
  }
}

// Cuenta de Finanzas por la que entra el dinero de la pasarela (la única llamada
// "Culqi" / "PayPal"). Sin una así, el movimiento queda sin cuenta y Finanzas la
// pone al validar, como con cualquier cobro.
const cacheCuentas = { ts: 0, cuentas: null };
async function cuentaPasarelaId(metodo) {
  try {
    if (!cacheCuentas.cuentas || Date.now() - cacheCuentas.ts > 10 * 60 * 1000) {
      // FinanzaPro guarda las cuentas como lista en fp_config/general.accounts;
      // la colección fp_accounts (la que se leía antes) está vacía en esta base,
      // y los movimientos quedaban sin cuenta. Se usan las dos.
      const [config, coleccion] = await Promise.all([
        getErpDb().collection("fp_config").doc("general").get(),
        getErpDb().collection("fp_accounts").get(),
      ]);
      const deConfig = config.exists && Array.isArray(config.data().accounts) ? config.data().accounts : [];
      const deColeccion = coleccion.docs.map((d) => ({ id: d.id, ...d.data() }));
      const vistos = new Set();
      cacheCuentas.cuentas = [...deConfig, ...deColeccion].filter((a) => {
        if (!a || a.id == null || vistos.has(String(a.id))) return false;
        vistos.add(String(a.id));
        return true;
      });
      cacheCuentas.ts = Date.now();
    }
    return erpCobranza.cuentaDePasarela(cacheCuentas.cuentas, metodo);
  } catch (e) {
    console.warn("cuentaPasarelaId: no se pudieron leer las cuentas de Finanzas:", e.message);
    return null;
  }
}

// Flag del ERP cobranzaLimaSinAutoHabilitar (configuracion/featureFlags; ON por defecto).
async function flagLimaSinAutoHabilitar() {
  try {
    const snap = await getErpDb().collection("configuracion").doc("featureFlags").get();
    const v = snap.exists ? snap.data().cobranzaLimaSinAutoHabilitar : undefined;
    return v === undefined ? true : v === true;
  } catch (e) {
    return true; // ante la duda, no habilitar solo
  }
}

/** Movimiento de adelanto en Finanzas por un pago online de un pedido web. */
async function registrarMovimientoWeb({ orderId, payload, pago, sourceType = "adelanto" }) {
  try {
    const erpDb = getErpDb();
    const txId = txIdPagoOnline("pedidos_web", orderId, pago.metodo, pago.id);
    const ref = erpDb.collection(FP_TRANSACTIONS_COLLECTION).doc(txId);
    const accountId = await cuentaPasarelaId(pago.metodo);
    const movimiento = {
      ...erpCobranza.crearMovimientoAbono({
        pedidoId: orderId,
        numeroPedido: orderId,
        clienteContacto: payload.clienteContacto || "",
        clienteNombre: `${payload.clienteNombre || ""} ${payload.clienteApellidos || ""}`.trim(),
        monto: pago.montoPen,
        fechaVentaPedido: new Date(),
        sourceType,
        usuarioEmail: erpCobranza.USUARIO_PORTAL,
        fechaPago: erpCobranza.fechaLima(),
        operationNumber: erpCobranza.normalizarOperacion(pago.id) || undefined,
        accountId: accountId || undefined,
      }),
      id: txId,
      paymentId: txId,
      sourceCollection: "pedidos_web",
      comprobanteHashes: [],
      pasarela: { metodo: pago.metodo, id: String(pago.id), ...(pago.montoUsd != null && { montoUsd: pago.montoUsd }) },
    };
    // create(): si el cobro y el webhook llegan los dos, el segundo no lo pisa.
    await ref.create(movimiento).catch((e) => {
      if (e.code !== 6 && !/already exists/i.test(String(e.message))) throw e;
    });
    return txId;
  } catch (e) {
    console.error(`registrarMovimientoWeb: no se pudo registrar el movimiento de ${orderId}:`, e);
    await registrarAnomaliaPago(`finanzas_${pago.metodo}_${pago.id}`, {
      motivo: "movimiento_finanzas_no_registrado", pedidoWebId: orderId, metodo: pago.metodo,
      pagoId: String(pago.id), montoPen: pago.montoPen, error: String(e.message || e),
    });
    return null;
  }
}

// Saldo de un pedido pagado en línea. Idempotente por el id del cobro: el
// cobro y el webhook pueden llegar los dos.
async function registrarPagoSaldo({ coleccion, pedidoId, pago, payment = {} }) {
  const erpDb = getErpDb();
  const ref = erpDb.collection(coleccion).doc(String(pedidoId));

  if (coleccion === "pedidos_web") {
    // Pedido web aún sin validar (landing con adelanto): lo pagado se suma al
    // adelanto, que es lo que el ERP toma al aprobarlo.
    let payload = null;
    await erpDb.runTransaction(async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists) throw new Error(`El pedido ${coleccion}/${pedidoId} ya no existe.`);
      const pedido = snap.data() || {};
      const previos = Array.isArray(pedido.pagosOnline) ? pedido.pagosOnline : [];
      if (previos.some((p) => p && String(p.id) === String(pago.id))) return;
      payload = pedido;
      const adelanto = pagos.redondear((Number(pedido.montoAdelanto) || 0) + pago.montoPen);
      t.set(ref, {
        ...pagos.montosPedidoPagado({ total: Number(pedido.montoTotal) || 0, montoPagadoPen: adelanto }),
        metodoPago: pago.metodo,
        pagadoAt: FieldValue.serverTimestamp(),
        pagosOnline: [...previos, { ...pago, verificadoPor: "servidor", fecha: new Date().toISOString() }],
        ...payment,
      }, { merge: true });
    });
    if (payload) await registrarMovimientoWeb({ orderId: String(pedidoId), payload, pago });
    await constanciaDelPago({ coleccion, pedidoId, pago });
    return;
  }

  // `pedidos` (validado por el ERP): como un pago de cobranza.
  const txId = txIdPagoOnline(coleccion, pedidoId, pago.metodo, pago.id);
  const movimientoRef = erpDb.collection(FP_TRANSACTIONS_COLLECTION).doc(txId);
  const [accountId, limaSinAuto] = await Promise.all([cuentaPasarelaId(pago.metodo), flagLimaSinAutoHabilitar()]);
  let resultado = null;
  await erpDb.runTransaction(async (t) => {
    const previo = await t.get(movimientoRef);
    const snap = await t.get(ref);
    if (previo.exists) return; // ya registrado
    if (!snap.exists) throw new Error(`El pedido ${coleccion}/${pedidoId} ya no existe.`);
    const pedido = snap.data() || {};
    const plan = erpCobranza.planificarPagoOnline(pedido, {
      pedidoId: String(pedidoId), coleccion, montoPagado: pago.montoPen, metodo: pago.metodo, medio: pago.medio, pagoId: pago.id,
      txId, accountId, autoHabilitar: erpCobranza.permiteAutoHabilitado(pedido, limaSinAuto),
    });
    const previos = Array.isArray(pedido.pagosOnline) ? pedido.pagosOnline : [];
    t.update(ref, {
      ...plan.updates,
      updatedAt: FieldValue.serverTimestamp(),
      // Lo que lee la tienda ("Mis pedidos").
      conDeuda: plan.nuevoSaldo > 0,
      montoDeuda: plan.nuevoSaldo,
      pagosOnline: [...previos, { ...pago, paymentId: txId, verificadoPor: "servidor", fecha: new Date().toISOString() }],
      ...payment,
    });
    t.set(movimientoRef, plan.movimiento);
    resultado = plan;
  });
  // Lo pagado no coincide con el saldo que se registró (el ERP cambió el pedido
  // entre el cobro y el registro): queda para revisarlo.
  if (resultado && Math.abs(resultado.montoPedido + (resultado.movimiento.deliveryMonto || 0) - pago.montoPen) > 0.01) {
    await registrarAnomaliaPago(`saldo_${pago.metodo}_${pago.id}`, {
      motivo: "pago_no_coincide_con_saldo", coleccion, pedidoId: String(pedidoId), metodo: pago.metodo,
      pagoId: String(pago.id), montoPen: pago.montoPen, registrado: resultado.montoPedido,
    });
  }
  await constanciaDelPago({ coleccion, pedidoId, pago });
}

async function marcarEnlacePagado({ enlaceId, pago, payment = {} }) {
  await db.runTransaction(async (t) => {
    const ref = db.collection("enlaces_pago").doc(enlaceId);
    const snap = await t.get(ref);
    if (!snap.exists || snap.data().estado === "pagado") return;
    t.set(ref, {
      estado: "pagado",
      pagadoEn: new Date().toISOString(),
      pagadoAt: FieldValue.serverTimestamp(),
      metodoPago: pago.metodo,
      montoPagado: pago.montoPen,
      ...payment,
    }, { merge: true });
  });
}

/**
 * Callable Function: Procesar pago con Culqi
 */
exports.processCulqiPayment = functions
  .runWith({ secrets: ["CULQI_SECRET_KEY"] })
  .https.onCall(async (data, context) => {
  if (esPrecalentamiento(data)) return precalentar();
  const { amount, currency, tokenId, description } = data || {};
  // El token de Yape no trae correo (el de tarjeta sí): va el de la cuenta, y si
  // no hay, el del portal. Culqi lo exige para el cargo.
  const email = String((data && data.email) || (context.auth && context.auth.token && context.auth.token.email) || "").trim() ||
    erpCobranza.USUARIO_PORTAL;
  const metadata = data && data.metadata && typeof data.metadata === "object" ? data.metadata : {};
  // El enlace de pago (pago rápido) se paga sin cuenta: el asesor lo manda por
  // el chat y basta con tener el link. Lo demás (checkout, saldo, sorteo) pide
  // sesión. Sin sesión, el uid de los cerrojos es "invitado".
  const soloEnlace = typeof metadata.enlaceId === "string" && Boolean(metadata.enlaceId.trim()) &&
    metadata.tipo !== "sorteo" && !String((data && data.checkoutIntentId) || metadata.checkoutIntentId || "").trim();
  if (!context.auth && !soloEnlace) {
    throw new functions.https.HttpsError("unauthenticated", "Debe estar autenticado para pagar.");
  }
  const uid = context.auth ? context.auth.uid : "invitado";

  // Tarjeta guardada: en vez del token, su id (crd_...) y un id de este intento
  // (el cerrojo). guardarTarjeta: guarda la del token antes de cobrar.
  const tarjetaId = data && data.tarjetaId ? String(data.tarjetaId) : "";
  // En la vuelta de la verificación del banco (authentication3DS) no se vuelve a guardar: ya se intentó en la primera.
  const guardarTarjeta = Boolean(data && data.guardarTarjeta) && !tarjetaId && !/^ype_/.test(String(tokenId || "")) && !(data && data.authentication3DS);
  if ((tarjetaId || guardarTarjeta) && !tarjetas.puedeGuardarTarjetas(context.auth)) {
    throw new functions.https.HttpsError("permission-denied", "Para usar tarjetas guardadas entra con tu correo o con Google.");
  }
  let tarjetaGuardada = null;
  if (tarjetaId) {
    if (!tarjetas.tarjetaIdValido(tarjetaId) || !tarjetas.intentoValido(data.intentoId)) {
      throw new functions.https.HttpsError("invalid-argument", "Faltan datos de la tarjeta guardada.");
    }
    // Solo las de esta cuenta: se busca en las suyas, no en las de nadie más.
    const tSnap = await refTarjetas(uid).collection("guardadas").doc(tarjetaId).get();
    if (!tSnap.exists) {
      throw new functions.https.HttpsError("not-found", "Esa tarjeta ya no está guardada. Elige otra o paga con una nueva.");
    }
    tarjetaGuardada = tSnap.data() || {};
  }
  const claveCerrojo = tarjetaId ? `tarjeta_${uid}_${data.intentoId}` : String(tokenId || "");

  if (!amount || !email || !claveCerrojo) {
    throw new functions.https.HttpsError("invalid-argument", "Faltan datos requeridos para el pago.");
  }
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "Monto inválido.");
  }
  const payCurrency = String(currency || "PEN").toUpperCase();
  const checkoutIntentId = String((data && data.checkoutIntentId) || metadata.checkoutIntentId || "").trim();
  const enlaceId = typeof metadata.enlaceId === "string" ? metadata.enlaceId.trim() : "";
  const pedidoId = String(metadata.pedidoId || metadata.orderId || "").trim();

  // ── 1) Qué se cobra y cuánto (del servidor) ────────────────────────────────
  let objetivo;
  let checkoutIntent = null;
  if (metadata.tipo === "sorteo") {
    // Ticket de sorteo: precio del sorteo × cantidad del ticket que creó
    // comprarTicketSorteoSecure. Un ticket ya pagado no se vuelve a cobrar.
    const tSnap = await db.collection("sorteos").doc(String(metadata.sorteoId))
      .collection("tickets").doc(String(metadata.ticketId)).get();
    if (!tSnap.exists) {
      throw new functions.https.HttpsError("not-found", "El ticket de sorteo no existe.");
    }
    const ticket = tSnap.data() || {};
    if (ticket.pagoConfirmado === true) {
      throw new functions.https.HttpsError("failed-precondition", "Este ticket ya está pagado.");
    }
    // Solo quien compró el ticket lo paga, y los tickets se acreditan a esa
    // cuenta (antes, al uid que mandara el navegador en la metadata).
    if (ticket.participanteUid && ticket.participanteUid !== uid) {
      throw new functions.https.HttpsError("permission-denied", "Este ticket no es de tu cuenta.");
    }
    const { montoCentimos } = await leerPrecioTicketSorteo(metadata.sorteoId, Number(ticket.cantidad));
    objetivo = {
      tipo: "sorteo",
      clave: `sorteo:${metadata.sorteoId}/${metadata.ticketId}`,
      montoCentimos,
      moneda: "PEN",
      metaCulqi: { sorteoId: String(metadata.sorteoId), ticketId: String(metadata.ticketId), uid: String(ticket.participanteUid || uid) },
    };
  } else if (checkoutIntentId) {
    // Si ya está pagada o reemplazada lo rechaza reservarCobroIntencion (paso 3),
    // después de ver si esto es el reintento de un cobro que ya salió bien.
    checkoutIntent = await readCheckoutIntent(checkoutIntentId, context);
    const cobroPen = pagos.cobroDeIntencion(checkoutIntent.intent);
    if (!cobroPen) {
      throw new functions.https.HttpsError("failed-precondition", "La intención no tiene un monto válido.");
    }
    objetivo = {
      tipo: "checkout",
      clave: `checkout:${checkoutIntent.id}`,
      montoCentimos: pagos.aCentimos(cobroPen),
      moneda: "PEN",
      metaCulqi: { checkoutIntentId: checkoutIntent.id },
    };
  } else if (enlaceId) {
    objetivo = await objetivoEnlace(enlaceId);
    objetivo.metaCulqi = { enlaceId };
  } else if (pedidoId) {
    objetivo = await objetivoSaldoPedido(pedidoId);
    objetivo.metaCulqi = { pedidoId: objetivo.pedidoId, coleccion: objetivo.coleccion };
  } else {
    throw new functions.https.HttpsError("invalid-argument", "El pago no indica qué se está pagando.");
  }

  if (payCurrency !== objetivo.moneda) {
    throw new functions.https.HttpsError("failed-precondition",
      objetivo.moneda === "USD" ? "Este pago se hace con PayPal." : `Este pago se cobra en ${objetivo.moneda}.`);
  }
  // La ventana de Culqi muestra el monto del navegador: si no es el del servidor,
  // no se cobra (ni más ni menos de lo que vio la persona). El ticket de sorteo
  // conserva su regla de siempre: se cobra el precio del servidor.
  if (objetivo.tipo !== "sorteo" && !pagos.coincideMonto(amount, objetivo.montoCentimos)) {
    console.warn(`processCulqiPayment: monto del cliente ${amount} != servidor ${objetivo.montoCentimos} (${objetivo.clave})`);
    throw new functions.https.HttpsError("failed-precondition",
      `El monto a pagar es ${formatoSoles(objetivo.montoCentimos)}. Recarga la página e inténtalo de nuevo.`);
  }
  const chargeAmount = objetivo.montoCentimos;

  const secretKey = process.env.CULQI_SECRET_KEY;
  if (!secretKey) {
    console.error("processCulqiPayment: CULQI_SECRET_KEY no configurada.");
    throw new functions.https.HttpsError("failed-precondition", "Pago no disponible temporalmente.");
  }

  // ── 2) El token: un token de Culqi es un cobro ─────────────────────────────
  // culqiCharges/{tokenId} se crea ANTES de cobrar y queda atado a este usuario
  // y a este objetivo. Antes no guardaba a qué pedido pertenecía: con el token
  // de una compra ya pagada se "pagaba" cualquier otro pedido sin cobrar nada.
  const isMobileCheckout = !!checkoutIntent?.intent?.mobile;
  let mobileAuthentication = null;
  const mobileDevice = isMobileCheckout ? String(data.deviceId || '') : '';
  if (isMobileCheckout) {
    // Una tarjeta guardada se cobra como en la web: sin el formulario de Culqi (sin dispositivo) y sin verificación del
    // banco; si el banco la pide, el pago se corta abajo. Un token nuevo sigue con su dispositivo y su 3DS.
    const sourceMode = /^(?:tkn|ype|crd)_(test|live)_[A-Za-z0-9]+$/.exec(tarjetaId || String(tokenId));
    const secretMode = /^sk_(test|live)_/.exec(secretKey || '');
    if (!sourceMode || !secretMode || sourceMode[1] !== secretMode[1]) throw new functions.https.HttpsError('failed-precondition', 'El medio de pago no corresponde a este entorno.');
    if (tarjetaId ? mobileDevice && !/^[A-Za-z0-9_-]{8,200}$/.test(mobileDevice) : !/^[A-Za-z0-9_-]{8,200}$/.test(mobileDevice)) {
      throw new functions.https.HttpsError('invalid-argument', 'No pudimos verificar el dispositivo del pago.');
    }
    if (tarjetaId && data.authentication3DS != null) throw new functions.https.HttpsError('invalid-argument', 'Una tarjeta guardada no lleva verificación del banco.');
    try { mobileAuthentication = mobileCheckout.threeDS(data.authentication3DS); } catch (error) { throw mobileCheckoutError(error); }
    if (checkoutIntent.intent.mobilePending3DS && checkoutIntent.intent.mobilePendingToken !== String(tokenId)) {
      throw new functions.https.HttpsError('failed-precondition', 'Completa o cancela la autenticación pendiente antes de iniciar otro pago.');
    }
  }
  const lockRef = db.collection("culqiCharges").doc(claveCerrojo);
  let previo;
  try {
    previo = await db.runTransaction(async (t) => {
      const snap = await t.get(lockRef);
      if (snap.exists) {
        const previous = snap.data() || {};
        if (isMobileCheckout && previous.status === 'challenge' && mobileAuthentication
          && previous.uid === uid && previous.objetivo === objetivo.clave && previous.deviceId === mobileDevice
          && previous.amount === chargeAmount && previous.currency === payCurrency) {
          t.update(lockRef, { status: 'processing', updatedAt: FieldValue.serverTimestamp() });
          return null;
        }
        return previous;
      }
      if (isMobileCheckout && mobileAuthentication) throw new functions.https.HttpsError('failed-precondition', 'La autenticación no corresponde a este pago.');
      t.create(lockRef, {
        tokenId: tarjetaId ? null : String(tokenId),
        ...(tarjetaId ? { tarjetaId } : {}),
        status: "processing",
        amount: chargeAmount,
        currency: payCurrency,
        uid,
        objetivo: objetivo.clave,
        ...(isMobileCheckout ? { deviceId: mobileDevice } : {}),
        createdAt: FieldValue.serverTimestamp(),
      });
      return null;
    });
  } catch (e) {
    // Sin el cerrojo no se cobra: es lo que impide cobrar dos veces el mismo token.
    console.error("processCulqiPayment: no se pudo reservar el token:", e.message);
    throw new functions.https.HttpsError("unavailable", "No pudimos iniciar el pago. Inténtalo de nuevo en unos segundos.");
  }

  if (previo) {
    if (previo.uid !== uid || previo.objetivo !== objetivo.clave) {
      console.warn(`processCulqiPayment: token ${tokenId} reusado para ${objetivo.clave} (era ${previo.objetivo})`);
      throw new functions.https.HttpsError("failed-precondition",
        "Este pago ya se usó. Vuelve a intentarlo desde el principio.");
    }
    if (previo.status === "succeeded") {
      // Reintento de la MISMA llamada (red cortada después del cobro).
      let pedidoWebId = null;
      if (checkoutIntent) {
        pedidoWebId = await createPaidWebOrderFromIntent({
          intentId: checkoutIntent.id, context,
          pago: { metodo: "culqi", id: String(previo.charge_id), montoPen: previo.amount / 100, moneda: "PEN" },
          payment: { culqiChargeId: String(previo.charge_id), montoPagado: previo.amount },
        }).catch((e) => { console.error("processCulqiPayment: recuperación del pedido falló:", e); return null; });
      }
      return {
        success: true, charge_id: previo.charge_id || null, outcome: previo.outcome || null,
        amount: previo.amount, pedidoWebId, idempotent: true,
      };
    }
    if (previo.status === "failed") {
      throw new functions.https.HttpsError("failed-precondition",
        "Este pago ya fue intentado y no se completó. Vuelve a intentarlo desde el principio.");
    }
    throw new functions.https.HttpsError("already-exists",
      "Este pago ya se está procesando. Espera unos segundos antes de reintentar.");
  }

  const marcarToken = (campos) => lockRef.set({ ...campos, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    .catch((e) => console.warn("processCulqiPayment: no se pudo actualizar culqiCharges:", e.message));

  if (isMobileCheckout && process.env.MOBILE_CHECKOUT_ENABLED !== 'true') {
    await marcarToken({ status: 'failed', error: 'pago móvil desactivado' });
    throw new functions.https.HttpsError('unavailable', 'El pago móvil no está disponible por ahora.');
  }
  if (isMobileCheckout) {
    // A confirmed receipt above must remain recoverable after inventory changes.
    try { await mobileCheckout.build(checkoutIntent.intent.mobile.input, uid, readMobileProducts, readMobileDesigns); }
    catch (error) { await marcarToken({ status: 'failed' }); throw mobileCheckoutError(error); }
  }

  // ── 3) Un cobro a la vez sobre el mismo pedido ─────────────────────────────
  let cerrojo = null;
  try {
    if (checkoutIntent) {
      await reservarCobroIntencion(checkoutIntent.ref, uid, "culqi");
    } else {
      cerrojo = await reservarCobroGenerico(objetivo.clave, uid, "culqi");
    }
  } catch (e) {
    await marcarToken({ status: "failed", error: e.message || "cobro en curso" });
    throw e;
  }
  const liberar = () => (checkoutIntent ? liberarCobroIntencion(checkoutIntent.ref) : liberarCobroGenerico(cerrojo));

  // Guardar la tarjeta nueva: Culqi la guarda con el token y se cobra con ella.
  // Si ya estaba guardada (o hay 5), se cobra con el token como siempre.
  let sourceId = tarjetaGuardada ? tarjetaGuardada.culqiCardId : tokenId;
  let tarjetaNueva = null;
  if (guardarTarjeta) {
    try {
      const g = await guardarTarjetaCulqi({ uid, email: String(context.auth.token.email).trim(), tokenId, secretKey });
      if (g.culqiCardId) {
        sourceId = g.culqiCardId;
        tarjetaNueva = g.tarjeta;
      }
    } catch (e) {
      await marcarToken({ status: "failed", error: e.message || "no se guardó la tarjeta" });
      await liberar();
      if (e instanceof functions.https.HttpsError) throw e;
      console.error("processCulqiPayment: no se pudo guardar la tarjeta:", e);
      throw new functions.https.HttpsError("internal", "No pudimos guardar tu tarjeta. No se te cobró nada; paga sin guardarla.");
    }
  }

  // ── 4) El cobro ────────────────────────────────────────────────────────────
  let response;
  let result;
  try {
    response = await fetch(`${CULQI_API}/charges`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${secretKey}` },
      body: JSON.stringify({
        amount: chargeAmount,
        currency_code: payCurrency,
        email,
        source_id: sourceId,
        description: description || "Pago en Walá",
        // Lo pone el servidor: el webhook lo lee de la API de Culqi para saber
        // qué se pagó, sin fiarse de lo que mande el navegador.
        metadata: { tipo: objetivo.tipo, uid, ...objetivo.metaCulqi },
        ...(isMobileCheckout && mobileDevice ? { antifraud_details: { device_finger_print_id: mobileDevice } } : {}),
        ...(isMobileCheckout && mobileAuthentication ? { authentication_3DS: mobileAuthentication } : {}),
      }),
    });
    result = await response.json();
  } catch (err) {
    // No se sabe si Culqi cobró. NO se libera el pedido: si el cargo existió, el
    // webhook lo registra; si no, se podrá reintentar pasados unos minutos.
    console.error("processCulqiPayment: respuesta de Culqi perdida:", err);
    await marcarToken({ status: "failed", error: err.message || "respuesta perdida" });
    await registrarAnomaliaPago(`culqi_token_${claveCerrojo}`, {
      motivo: "respuesta_perdida", metodo: "culqi", objetivo: objetivo.clave, uid, montoCentimos: chargeAmount,
    });
    throw new functions.https.HttpsError("unavailable",
      "No pudimos confirmar tu pago. No vuelvas a pagar todavía: si se realizó, aparecerá en «Mis pedidos» en unos minutos. Si no, podrás intentarlo de nuevo.");
  }

  // Con una tarjeta guardada (o la que se acaba de guardar) no se abre la verificación en la app: como en la web, el
  // pago se corta y no se cobra nada.
  if (isMobileCheckout && /^crd_/.test(String(sourceId)) && response.status === 201 && !(result.object === 'charge' && /^chr_/.test(String(result.id || '')))) {
    await marcarToken({ status: 'failed', error: 'se requiere autenticación bancaria' }); await liberar();
    throw new functions.https.HttpsError('failed-precondition', tarjetaNueva
      ? 'Tu banco pide una verificación adicional. No se te cobró nada; tu tarjeta quedó guardada. Vuelve a pagar con la tarjeta nueva sin guardarla.'
      : 'Tu banco pide una verificación adicional para esta tarjeta. No se te cobró nada; paga con una tarjeta nueva.');
  }
  if (isMobileCheckout && response.status === 201 && !(result.object === 'charge' && /^chr_/.test(String(result.id || '')))) {
    if (mobileAuthentication) {
      await marcarToken({ status: 'failed' }); await liberar();
      throw new functions.https.HttpsError('failed-precondition', 'El banco no confirmó la autenticación.');
    }
    await marcarToken({ status: 'challenge' });
    await checkoutIntent.ref.set({ mobilePending3DS: true, mobilePendingToken: String(tokenId) }, { merge: true });
    await liberar();
    return { success: false, requires3DS: true };
  }

  if (!isMobileCheckout && response.status === 201 && !(result.object === 'charge' && /^chr_/.test(String(result.id || '')))) {
    await marcarToken({ status: 'failed', error: 'se requiere autenticación bancaria' }); await liberar();
    throw new functions.https.HttpsError('failed-precondition', 'Tu banco solicita verificación adicional. Este intento no se completó.');
  }

  if (!response.ok) {
    console.error("Error de Culqi:", result);
    await marcarToken({ status: "failed", error: result.user_message || "rechazo de Culqi" });
    await liberar();
    throw new functions.https.HttpsError("internal", result.user_message || "Culqi no pudo procesar el pago.");
  }

  if (result.object !== 'charge' || !/^chr_/.test(String(result.id || ''))
    || Number(result.amount) !== chargeAmount || result.currency_code !== payCurrency) {
    // Ambiguous response: keep the payment lock. Never show paid or retry blindly.
    await registrarAnomaliaPago(`culqi_token_${claveCerrojo}`, { motivo: 'respuesta_no_verificable', metodo: 'culqi', uid, objetivo: objetivo.clave });
    throw new functions.https.HttpsError('unavailable', 'Estamos comprobando tu pago. No vuelvas a pagar todavía.');
  }
  const chargeId = String(result.id);
  await marcarToken({ status: "succeeded", charge_id: chargeId, outcome: result.outcome || null, amount: chargeAmount });

  // ── 5) Registrar lo pagado. El cobro YA ocurrió: un fallo aquí no se le
  // devuelve como error a la persona, queda en pagos_anomalias y el webhook lo
  // vuelve a intentar.
  const pago = {
    metodo: "culqi", id: chargeId, montoPen: chargeAmount / 100, moneda: "PEN",
    medio: constancia.medioDeCargoCulqi(result, tarjetaId ? "" : tokenId),
  };
  // Con una tarjeta guardada, Culqi puede no repetir la marca y los 4 dígitos en el cargo.
  const conocida = tarjetaGuardada || tarjetaNueva;
  if (conocida && pago.medio.tipo === "tarjeta" && !pago.medio.ultimos && conocida.ultimos4) {
    pago.medio = { tipo: "tarjeta", marca: conocida.marca || pago.medio.marca, ultimos: conocida.ultimos4 };
  }
  const payment = { culqiChargeId: chargeId, montoPagado: chargeAmount };
  let createdPedidoWebId = null;
  try {
    if (objetivo.tipo === "checkout") {
      createdPedidoWebId = await createPaidWebOrderFromIntent({ intentId: checkoutIntent.id, context, pago, payment });
    } else if (objetivo.tipo === "saldo") {
      await registrarPagoSaldo({ coleccion: objetivo.coleccion, pedidoId: objetivo.pedidoId, pago, payment });
      await marcarWalaPedidoPagado({ pedidoId: objetivo.pedidoId, metodoPago: "culqi", montoPagado: chargeAmount });
    } else if (objetivo.tipo === "enlace") {
      await marcarEnlacePagado({ enlaceId: objetivo.enlaceId, pago, payment: { culqiChargeId: chargeId } });
    } else if (objetivo.tipo === "sorteo") {
      await confirmarTicketSorteoDesdePago({
        metadata: { tipo: "sorteo", ...objetivo.metaCulqi }, pagoId: chargeId, metodoPago: "culqi",
      });
    }
  } catch (e) {
    console.error(`processCulqiPayment: cobro ${chargeId} aprobado pero no se pudo registrar:`, e);
    await registrarAnomaliaPago(`culqi_${chargeId}`, {
      motivo: "cobrado_sin_registrar", metodo: "culqi", chargeId, objetivo: objetivo.clave, uid,
      montoCentimos: chargeAmount, error: String(e.message || e),
    });
  }
  if (!checkoutIntent) await liberarCobroGenerico(cerrojo);

  return {
    success: true,
    charge_id: chargeId,
    outcome: result.outcome,
    amount: chargeAmount,
    pedidoWebId: createdPedidoWebId,
    tarjetaGuardada: tarjetaNueva ? tarjetas.tarjetaParaCliente(tarjetaNueva.culqiCardId, tarjetaNueva) : null,
  };
});

/**
 * Callable: las tarjetas guardadas de la cuenta (marca y últimos 4; el número
 * lo tiene Culqi). `puede`: si la cuenta puede guardar tarjetas.
 */
exports.misTarjetasSecure = functions.https.onCall(async (data, context) => {
  if (esPrecalentamiento(data)) return precalentar();
  const uid = requireAuth(context);
  if (!tarjetas.puedeGuardarTarjetas(context.auth)) return { puede: false, tarjetas: [] };
  const snap = await refTarjetas(uid).collection("guardadas").orderBy("creadaAt", "desc").get();
  return {
    puede: true,
    maximo: tarjetas.MAX_TARJETAS,
    tarjetas: snap.docs.map((d) => tarjetas.tarjetaParaCliente(d.id, d.data() || {})),
  };
});

/** Callable: borra una tarjeta guardada, en Culqi y aquí. */
exports.borrarTarjetaSecure = functions
  .runWith({ secrets: ["CULQI_SECRET_KEY"] })
  .https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const id = data && data.id;
  if (!tarjetas.tarjetaIdValido(id)) throw new functions.https.HttpsError("invalid-argument", "Tarjeta no válida.");
  const ref = refTarjetas(uid).collection("guardadas").doc(id);
  if (!(await ref.get()).exists) return { ok: true };
  const secretKey = process.env.CULQI_SECRET_KEY;
  if (!secretKey) throw new functions.https.HttpsError("failed-precondition", "No disponible temporalmente.");
  const r = await culqiApi(secretKey, `/cards/${encodeURIComponent(id)}`, { method: "DELETE" });
  // Si Culqi ya no la tiene (404), igual se quita de la lista.
  if (!r.ok && r.status !== 404) {
    console.error("borrarTarjetaSecure: Culqi no la borró:", r.status, r.json);
    throw new functions.https.HttpsError("internal", "No pudimos quitar la tarjeta. Inténtalo de nuevo.");
  }
  await ref.delete();
  return { ok: true };
});

/**
 * Callable (Admin): asigna o revoca el rol admin de un usuario vía custom claims (H-01/H-09).
 * Solo un admin (claim o, como puente de bootstrap, doc adminUsers) puede ejecutarla.
 * El bootstrap inicial de los primeros superadmins se hace con scripts/set-admin-claims.js
 * (cuenta de servicio), porque al inicio nadie tiene aún el claim.
 */
exports.setAdminClaim = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Debe estar autenticado.");
  }
  if (!(await callerIsAdmin(context))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede asignar roles.");
  }

  let { targetUid, targetEmail, makeAdmin = true } = data || {};
  if (!targetUid && !targetEmail) {
    throw new functions.https.HttpsError("invalid-argument", "Se requiere targetUid o targetEmail.");
  }

  try {
    if (!targetUid) {
      const u = await auth.getUserByEmail(String(targetEmail).trim().toLowerCase());
      targetUid = u.uid;
    }
    await auth.setCustomUserClaims(
      targetUid,
      makeAdmin === true ? { admin: true, role: "superadmin" } : { admin: false }
    );
    return { success: true, uid: targetUid, admin: makeAdmin === true };
  } catch (err) {
    if (err instanceof functions.https.HttpsError) throw err;
    console.error("setAdminClaim error:", err);
    throw new functions.https.HttpsError("internal", err.message || "No se pudo asignar el claim.");
  }
});

/**
 * Callable: chequea si un número de documento (DNI/CE/pasaporte) ya está en uso por
 * OTRA cuenta antes de guardarlo en el registro / completar perfil.
 *
 * Por qué existe: las reglas de portal_clientes_users solo permiten `read` a
 * isOwner(userId) || isAdmin() (ver firestore.rules), así que una query filtrada por
 * `dni` (no por el id del doc) nunca puede probarle a Firestore que cumple esa regla y
 * el cliente recibía `permission-denied` para cualquier usuario no-admin — bloqueando
 * el alta de cuentas nuevas. Aquí se usa el Admin SDK, que no pasa por las reglas.
 */
exports.checkDniAvailableSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const dniNorm = String(data?.dni || "").trim().replace(/\s/g, "");
  if (!dniNorm) {
    throw new functions.https.HttpsError("invalid-argument", "Se requiere el documento.");
  }

  try {
    const snap = await db.collection(PORTAL_USERS_COLLECTION).where("dni", "==", dniNorm).get();
    const usedByOther = snap.docs.some((d) => d.id !== uid);
    return { available: !usedByOther };
  } catch (err) {
    console.error("checkDniAvailableSecure error:", err);
    throw new functions.https.HttpsError("internal", err.message || "No se pudo verificar el documento.");
  }
});

// ════════════════════════════════════════════════════════════════════════════
// MIS PEDIDOS — solo los pedidos que la cuenta demuestra que son suyos
// ════════════════════════════════════════════════════════════════════════════
// Antes el navegador buscaba los pedidos por el DNI del perfil, y ese DNI lo
// escribe el propio usuario sin comprobarlo: registrándose con el DNI de un
// comprador invitado se veían sus pedidos (nombre, dirección, teléfono…).
// Ahora se buscan aquí y solo se devuelven completos los que la cuenta compró,
// los de su correo VERIFICADO y los que vinculó con número de pedido + teléfono.
// Lo que solo coincide por DNI va como resumen sin datos personales.
// La lógica pura está en ./misPedidosLogic (tests en functions/test).
const misPedidos = require("./misPedidosLogic");

// Intentos de vínculo por cuenta (solo servidor; el cliente no lo lee).
const VINCULO_INTENTOS_COLLECTION = "pedidos_vinculo_intentos";

function requireCuentaReal(context) {
  const uid = requireAuth(context);
  // La sesión anónima del checkout no es una cuenta: no tiene
  // pedidos "propios" que listar ni puede vincular nada.
  if (context.auth.token?.firebase?.sign_in_provider === "anonymous") {
    throw new functions.https.HttpsError("permission-denied", "Inicia sesión con tu cuenta.");
  }
  return uid;
}

/** Lee el DNI y los vínculos del perfil (nunca del cliente). */
async function leerCuentaPedidos(uid, token) {
  const perfilSnap = await db.collection(PORTAL_USERS_COLLECTION).doc(uid).get();
  const perfil = perfilSnap.exists ? perfilSnap.data() : {};
  const vinculados = new Set();
  for (const v of Array.isArray(perfil.pedidosVinculados) ? perfil.pedidosVinculados : []) {
    if (v && v.ruta) vinculados.add(String(v.ruta));
    if (v && v.clave) vinculados.add(`clave:${v.clave}`);
  }
  return {
    uid,
    email: misPedidos.normEmail(token?.email),
    emailVerificado: token?.email_verified === true,
    dniRaw: perfil.dni != null ? String(perfil.dni) : "",
    dni: misPedidos.normDoc(perfil.dni),
    vinculados,
    vinculos: Array.isArray(perfil.pedidosVinculados) ? perfil.pedidosVinculados : [],
  };
}

/**
 * Todas las consultas EN PARALELO (antes el navegador encadenaba hasta ~9
 * consultas una detrás de otra). Devuelve docs únicos por ruta.
 */
async function buscarPedidosDeCuenta(cuenta, { estricto = false } = {}) {
  const erpDb = getErpDb() || db;
  const consultas = [];
  const docs = new Map();
  const guardar = (coleccion) => (snap) => {
    snap.docs.forEach((d) => {
      const ruta = `${coleccion}/${d.id}`;
      if (!docs.has(ruta)) docs.set(ruta, { id: d.id, ...d.data(), _coleccion: coleccion });
    });
  };
  // Vincular el pedido real, aunque al aprobarlo el ERP cambie su número
  // y deje de conservar el correo de la compra.
  cuenta.invitados = new Set();
  consultas.push(invitados.deCuenta(cuenta).then((pedidos) => {
    for (const p of pedidos) {
      const ruta = p._coleccion + "/" + p.id;
      cuenta.invitados.add(ruta);
      cuenta.vinculados.add(ruta);
      docs.set(ruta, p);
    }
  }));
  const valoresDni = [...new Set([cuenta.dni, cuenta.dniRaw].filter(Boolean))];

  for (const col of misPedidos.COLECCIONES_PEDIDOS) {
    const ref = erpDb.collection(col);
    consultas.push(ref.where("buyerUid", "==", cuenta.uid).get().then(guardar(col)));
    if (col !== "wala_pedidos") {
      consultas.push(ref.where("userId", "==", cuenta.uid).get().then(guardar(col)));
    }
    if (valoresDni.length) {
      consultas.push(ref.where("clienteNumeroDocumento", "in", valoresDni).get().then(guardar(col)));
      consultas.push(ref.where("dni", "in", valoresDni).get().then(guardar(col)));
    }
    // Correo verificado: trae también pedidos hechos con otro DNI (o sin DNI).
    if (cuenta.email && cuenta.emailVerificado && col !== "wala_pedidos") {
      for (const campo of misPedidos.CAMPOS_CORREO) {
        consultas.push(ref.where(campo, "==", cuenta.email).get().then(guardar(col)));
      }
    }
  }
  for (const v of cuenta.vinculos) {
    const [col, id] = String(v?.ruta || "").split("/");
    if (misPedidos.COLECCIONES_PEDIDOS.includes(col) && id) {
      consultas.push(
        erpDb.collection(col).doc(id).get().then((d) => {
          if (d.exists) guardar(col)({ docs: [d] });
        })
      );
    }
  }

  // Una consulta que falle (índice, permisos del ERP…) no tumba las demás.
  // Con `estricto` (borrar la cuenta) sí: sin todas no se sabe si queda un
  // pedido en curso.
  const resultados = await Promise.allSettled(consultas);
  const fallidas = resultados.filter((r) => r.status === "rejected");
  fallidas.forEach((r) => console.warn("misPedidosSecure: consulta fallida:", r.reason?.message));
  if (estricto && fallidas.length) {
    throw new functions.https.HttpsError("unavailable", "No pudimos revisar tus pedidos. Inténtalo de nuevo en un momento.");
  }
  return [...docs.values()];
}

// Copias de Walá (wala_pedidos) de pedidos web que el ERP eliminó sin aprobarlos.
// El ERP borra pedidos_web tanto al aprobar (antes crea el pedido con
// origenPedidoWebId / portalPseudoOrderId) como al eliminar; la copia nunca se
// enteraba y seguía en "Mis pedidos". Solo se miran copias sin pagar y
// pendientes de pago, y se comprueba en el ERP doc por doc (si una consulta
// falla, la copia se muestra: mejor de más que esconder un pedido real).
async function quitarCopiasEliminadasEnErp(encontrados) {
  const erpDb = getErpDb() || db;
  const clave = (p) => String(p.numeroPedido || p.id || "");
  const conocidos = new Set();
  encontrados.forEach((p) => {
    if (p._coleccion === "pedidos_web") conocidos.add(String(p.id)).add(clave(p));
    if (p._coleccion === "pedidos") {
      [p.origenPedidoWebId, p.portalPseudoOrderId].forEach((v) => { if (v) conocidos.add(String(v)); });
    }
  });
  // Una copia con un pago real (montoPagado: un adelanto por Culqi/PayPal) no se
  // da por borrada aunque falte en el ERP: el cliente pagó y debe verla (con su
  // saldo si lo tiene).
  const dudosas = encontrados.filter((p) => p._coleccion === "wala_pedidos" && !p.pagado && !(Number(p.montoPagado) > 0) &&
    (p.estadoWala || "pendiente_pago") === "pendiente_pago" && clave(p) && !conocidos.has(clave(p)));
  const eliminadas = new Set();
  await Promise.all(dudosas.map(async (p) => {
    const id = clave(p);
    try {
      const [web, webPorNumero, aprobadoA, aprobadoB] = await Promise.all([
        erpDb.collection("pedidos_web").doc(id).get(),
        erpDb.collection("pedidos_web").where("numeroPedido", "==", id).limit(1).get(),
        erpDb.collection("pedidos").where("origenPedidoWebId", "==", id).limit(1).get(),
        erpDb.collection("pedidos").where("portalPseudoOrderId", "==", id).limit(1).get(),
      ]);
      if (!web.exists && webPorNumero.empty && aprobadoA.empty && aprobadoB.empty) eliminadas.add(p);
    } catch (e) {
      console.warn("misPedidosSecure: no se pudo comprobar la copia", id, e.message);
    }
  }));
  return eliminadas.size ? encontrados.filter((p) => !eliminadas.has(p)) : encontrados;
}

exports.misPedidosSecure = functions
  .runWith({ memory: "512MB" })
  .https.onCall(async (data, context) => {
    // Despertador: la tienda lo llama al abrir la cuenta para que la primera
    // carga real no espere el arranque en frío.
    if (data?.ping) return { ok: true };
    const uid = requireCuentaReal(context);
    try {
      const cuenta = await leerCuentaPedidos(uid, context.auth.token);
      if (data?.vincularInvitados === true) {
        if (cuenta.emailVerificado && cuenta.email) await invitados.deCuenta(cuenta, { soloNuevos: true });
        return { emailVerificado: cuenta.emailVerificado };
      }
      const encontrados = await quitarCopiasEliminadasEnErp(await buscarPedidosDeCuenta(cuenta));
      const { visibles, pendientes } = misPedidos.clasificarPedidos(encontrados, cuenta);
      // Pedidos del ERP: la deuda que se muestra es la que se cobra al pagar en
      // línea (saldo de cobranza + delivery del restante), no un montoPendiente
      // que el ERP recalcula recién al guardar.
      const conSaldoReal = visibles.map((p) => {
        // Pedido web sin validar en el ERP (p. ej. por WhatsApp): objetivoSaldo no
        // deja pagarlo en línea, así que no se ofrece "Pagar deuda" (daba error).
        if (p._coleccion === "pedidos_web" && p.pagoOnline?.verificadoPor !== "servidor") {
          return { ...p, conDeuda: false };
        }
        if (p._coleccion !== "pedidos") return p;
        const saldo = p.deletedAt || p.estadoGeneral === "Anulado" ? 0 : erpCobranza.saldoCobrableOnline(p);
        return { ...p, montoDeuda: saldo, conDeuda: saldo > 0 };
      });
      return {
        pedidos: conSaldoReal.map((p) => misPedidos.serializarParaCliente(p)),
        pendientes,
        emailVerificado: cuenta.emailVerificado,
      };
    } catch (err) {
      console.error("misPedidosSecure error:", err);
      throw new functions.https.HttpsError("internal", "No se pudieron cargar tus pedidos.");
    }
  });

// ════════════════════════════════════════════════════════════════════════════
// BORRAR MI CUENTA — la app (Mi cuenta › Ajustes) y la web (/cuenta/ajustes)
// ════════════════════════════════════════════════════════════════════════════
// Qué se borra, qué se conserva (pedidos y registros de pago) y qué impide
// borrar todavía: ./eliminarCuentaLogic.js. El manejador: ./eliminarCuenta.js.
// Página pública para Google Play: /eliminar-cuenta (la web).
const { crearEliminarCuenta } = require("./eliminarCuenta");

/** Los pedidos de la cuenta, como misPedidosSecure (visibles = los que demostró que son suyos). */
async function pedidosParaBorrarCuenta(uid, token) {
  const cuenta = await leerCuentaPedidos(uid, token);
  const encontrados = await quitarCopiasEliminadasEnErp(await buscarPedidosDeCuenta(cuenta, { estricto: true }));
  const { visibles } = misPedidos.clasificarPedidos(encontrados, cuenta);
  return { visibles, todos: encontrados };
}

exports.eliminarCuentaSecure = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB", secrets: ["CUENTAS_ELIMINADAS_SAL"] })
  .https.onCall((data, context) => crearEliminarCuenta({
    db,
    auth,
    bucket: admin.storage().bucket(),
    FieldValue,
    HttpsError: functions.https.HttpsError,
    logger: functions.logger,
    buscarPedidos: pedidosParaBorrarCuenta,
    // Sal del hash del registro (cuentasEliminadas/{hash}): secreto de Secret
    // Manager (firebase functions:secrets:set CUENTAS_ELIMINADAS_SAL). NO
    // cambiarla después: los reintentos de una cuenta a medio borrar dejarían de
    // encontrar su registro. El valor fijo es solo para emuladores y pruebas.
    sal: process.env.CUENTAS_ELIMINADAS_SAL || "wala-cuentas-eliminadas-v1",
  })(data, context));

/**
 * Vincula a la cuenta un pedido que coincide por DNI, probando que se conoce:
 * número de pedido + teléfono con el que se hizo. Máx. 5 intentos por hora.
 */
exports.vincularPedidoSecure = functions.https.onCall(async (data, context) => {
  const uid = requireCuentaReal(context);
  const ref = String(data?.ref || "");
  const [col, id] = ref.split("/");
  if (!misPedidos.COLECCIONES_PEDIDOS.includes(col) || !id || ref.split("/").length !== 2) {
    throw new functions.https.HttpsError("invalid-argument", "Pedido no válido.");
  }

  // Límite de intentos ANTES de mirar el pedido (no da pistas por tiempo).
  const intentosRef = db.collection(VINCULO_INTENTOS_COLLECTION).doc(uid);
  const veredicto = await db.runTransaction(async (t) => {
    const snap = await t.get(intentosRef);
    const r = misPedidos.evaluarIntentos(snap.exists ? snap.data() : null, Date.now());
    t.set(intentosRef, r.siguiente);
    return r;
  });
  if (!veredicto.permitido) {
    const minutos = Math.max(1, Math.ceil((veredicto.esperaMs || 0) / 60000));
    throw new functions.https.HttpsError(
      "resource-exhausted",
      `Demasiados intentos. Vuelve a intentarlo en ${minutos} min.`
    );
  }

  const cuenta = await leerCuentaPedidos(uid, context.auth.token);
  const erpDb = getErpDb() || db;
  const snap = await erpDb.collection(col).doc(id).get();
  const pedido = snap.exists ? { id: snap.id, ...snap.data(), _coleccion: col } : null;
  // Solo pedidos con el MISMO documento del perfil: no sirve para "reclamar"
  // pedidos de cualquiera adivinando números.
  const dniPedido = misPedidos.normDoc(pedido?.clienteNumeroDocumento || pedido?.dni);
  const mismoDni = !!cuenta.dni && dniPedido === cuenta.dni;
  if (!pedido || misPedidos.esPedidoInvitado(pedido) || !mismoDni || !misPedidos.pruebaDeVinculo(pedido, data || {})) {
    // Mismo mensaje en todos los casos: no revela si el pedido existe.
    throw new functions.https.HttpsError(
      "permission-denied",
      "El número de pedido o el teléfono no coinciden con este pedido."
    );
  }

  const clave = misPedidos.claveDeNegocio(pedido);
  await db.collection(PORTAL_USERS_COLLECTION).doc(uid).set(
    {
      pedidosVinculados: FieldValue.arrayUnion({ ruta: ref, ...(clave ? { clave: String(clave) } : {}) }),
    },
    { merge: true }
  );
  return { ok: true };
});

// ════════════════════════════════════════════════════════════════════════════
// ECONOMÍA SERVER-AUTHORITATIVE (Fase 0, H-06)
// Todo earn/spend de monedas/kapiCoins se hace aquí, transaccional e idempotente.
// El cliente solo invoca estas callables; nunca escribe campos de saldo (las reglas
// los bloquean). La lógica pura (fechas Lima, débito FIFO, sorteo, HMAC) está en
// ./economyLogic y se prueba en functions/test/economyLogic.test.js.
// ════════════════════════════════════════════════════════════════════════════

function requireAuth(context) {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Debe estar autenticado.");
  }
  return context.auth.uid;
}

// ── Alimentar a Walito (monedas + racha) ────────────────────────────────────────
// Antes esto acreditaba `kapiCoins`, una segunda moneda que NO servía para
// nada: el descuento del checkout siempre ha leído `monedas`. Encima el cron
// mensual vaciaba `kapiCoins`, así que lo único que caducaba era el contador que
// no descontaba, y las monedas de verdad se acumulaban para siempre. Ahora
// alimentar da monedas directamente y son ellas las que caducan a fin de mes.
exports.feedKapiSecure = functions.https.onCall(async (data, context) => {
  // Calentamiento: el cliente llama con { ping: true } al abrir el panel de
  // Walito. Sin instancias mínimas, la primera llamada del día arrancaba en frío
  // (varios segundos) justo cuando el usuario pulsaba "Alimentar". No toca nada.
  if (data && data.ping) return { warm: true };
  const uid = requireAuth(context);
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const today = limaTodayStr();
  const weekStart = limaWeekStartStr();
  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();
      if (u.lastKapiClaimDate === today) {
        throw new functions.https.HttpsError("already-exists", "Ya alimentaste a Walito hoy.");
      }
      const previo = u.weeklyClaimsData || null;
      // Los días de esta semana ANTES de hoy (para arrancar la cuenta de la ruleta).
      const diasPreviosSemana = previo && previo.weekStart === weekStart && Array.isArray(previo.daysClaimed)
        ? previo.daysClaimed.length : 0;
      let weekly = previo || { weekStart, daysClaimed: [] };
      if (weekly.weekStart !== weekStart) weekly = { weekStart, daysClaimed: [today] };
      else if (!weekly.daysClaimed.includes(today)) weekly.daysClaimed.push(today);
      // Ruleta, 7 días cuando sea: cada día que se alimenta suma 1 y no se
      // reinicia el lunes. Quien no tenía cuenta arranca con los días de esta
      // semana y, si le quedaba un giro con la regla de antes, lo conserva.
      weekly.ruleta = sumarDiaRuleta(previo && previo.ruleta, today, {
        dias: diasPreviosSemana,
        listo: !!semanaDeGiroPendiente(u, { modoDesbloqueo: "racha7", semanaDeGracia: true }),
      });

      let add = 1;
      if (u.activeMultiplier === "kapi_double_3d" && u.multiplierExpiresAt &&
        new Date(u.multiplierExpiresAt) > new Date()) {
        add = 2;
      }
      // La felicidad decae por los dias sin comer ANTES de sumar la de hoy. Antes
      // solo subia: tras 10 comidas quedaba clavada en 100/100 para siempre, y el
      // propio tutorial promete que si dejas de alimentarlo la barra baja.
      const felicidadHoy = felicidadKapiHoy(u.kapiHappiness, u.lastKapiClaimDate, today);
      // Ya no hay tope mensual: se alimenta una vez al día (lastKapiClaimDate lo
      // garantiza), así que el máximo natural son los días que tenga el mes.
      const nuevoSaldo = (u.monedas || 0) + add;
      const updates = {
        monedas: nuevoSaldo,
        lastKapiClaimDate: today,
        kapiHappiness: Math.min(100, felicidadHoy + KAPI_HAPPINESS_STEP),
        weeklyClaimsData: weekly,
      };
      // Al completar los 7 dias se "abre" el giro de esa semana. Se guarda aparte
      // porque weeklyClaimsData se reinicia cada lunes: sin esto, la constancia de
      // haber completado la semana se perdia y solo se podia girar el domingo.
      if ((weekly.daysClaimed || []).length >= 7) {
        updates.ruletaDisponibleDe = weekly.weekStart;
      }
      t.update(userRef, updates);
      writeLedger(t, uid, {
        type: "earn",
        amount: add,
        source: "feed_kapi",
        balanceAfter: nuevoSaldo,
      });
      // `reward` = lo que se acreditó de verdad (2 con el multiplicador), para
      // que la animación no enseñe una cantidad distinta de la que sube el saldo.
      return { success: true, reward: add, ...updates };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("feedKapiSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al alimentar a Walito.");
  }
});

// ── Recompensa diaria de Ball Sort ────────────────────────────────────────────
// La de antes, SIN prueba de que se jugó: la usan las apps ya instaladas (la
// app de Android trae su copia de la web). La app nueva cobra con
// registrarPartidaBolitasSecure, que comprueba la partida. Estos cobros quedan
// en el libro mayor como "ball_sort_daily_sin_prueba"; con
// loyaltyConfig/global.bolitasExigirPrueba = true se dejan de aceptar.
exports.claimBallSortRewardSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const today = limaTodayStr();
  try {
    const config = await db.collection("loyaltyConfig").doc("global").get();
    if (config.exists && config.data().bolitasExigirPrueba === true) {
      throw new functions.https.HttpsError("failed-precondition", "Actualiza la app para ganar monedas con Las Bolitas de Walito.");
    }
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();
      if (u.lastBallSortReward === today) {
        throw new functions.https.HttpsError("already-exists", "Ya reclamaste tu recompensa de hoy.");
      }
      const newBalance = (u.monedas || 0) + BALLSORT_REWARD;
      t.update(userRef, {
        monedas: newBalance,
        lastBallSortReward: today,
      });
      writeLedger(t, uid, {
        type: "earn",
        amount: BALLSORT_REWARD,
        source: "ball_sort_daily_sin_prueba",
        balanceAfter: newBalance,
      });
      return { success: true, reward: BALLSORT_REWARD };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("claimBallSortRewardSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al reclamar la recompensa.");
  }
});

// ── Las Bolitas de Walito: un cupón de marca ────────────────────────────────────
// El del reto patrocinado y los premios del ranking semanal. Lleva brandId:
// calcularDescuentoCupon lo aplica solo sobre los productos de esa marca.
// Va dentro de una transacción (t) o de un lote; devuelve lo que se muestra.
function crearCuponBolitas(t, ref, uid, plantilla, { origen, titulo, marcaId, marcaNombre }) {
  const cupon = {
    id: ref.id,
    code: generateCouponCode(),
    tipo: plantilla.tipo,
    titulo,
    texto: bolitas.textoCupon(plantilla, marcaNombre),
    expiraEn: limaFechaEnDias(plantilla.vigenciaDias),
    marcaNombre: marcaNombre || null,
  };
  t.set(ref, {
    uid,
    origen,
    code: cupon.code,
    tipo: cupon.tipo,
    titulo: cupon.titulo,
    texto: cupon.texto,
    descuentoPct: plantilla.descuentoPct,
    descuentoMonto: plantilla.descuentoMonto,
    topeDescuento: plantilla.topeDescuento,
    brandId: marcaId || null,
    marcaNombre: marcaNombre || null,
    expiraEn: cupon.expiraEn,
    status: "active",
    orderId: null,
    usadoAt: null,
    createdAt: FieldValue.serverTimestamp(),
  });
  return cupon;
}

// ── Las Bolitas de Walito: una partida ganada, comprobada ───────────────────────
// La app manda cada nivel o reto que gana: { modo: 'nivel' | 'reto', nivel |
// fecha, movimientos: [[de, a]…], tubos }. El servidor rearma el nivel con el
// mismo motor del celular (bolitasMotor.mjs, copia generada) y repite los
// movimientos. Si resuelve el nivel:
//  - paga el premio diario (+BALLSORT_REWARD) si hoy no se cobró (fuente
//    "ball_sort_daily" en el libro mayor: la comprobada)
//  - marca la misión del día ('bolitas_nivel' o 'bolitas_reto') en
//    userActions, como recordMissionActionSecure, pero sin que el celular la
//    declare
//  - si es el reto de hoy, lo anota en el ranking: bolitasRetos/{fecha}_{uid}
//    (el mejor del día) y bolitasSemanas/{lunes}_{uid} (la semana). Esas dos
//    colecciones no se leen desde el celular: el ranking sale de
//    getRankingBolitasSecure, con el nombre corto ("Lucía R.").
// Devuelve { success, reward, ya (ya había cobrado hoy), movimientos, mejor (el
// reto mejoró lo de hoy) }.
exports.registrarPartidaBolitasSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const hoy = limaTodayStr();
  let partida;
  try {
    partida = await bolitas.comprobarPartidaBolitas(data, hoy);
  } catch (e) {
    if (e.codigo) throw new functions.https.HttpsError(e.codigo, e.message);
    console.error("registrarPartidaBolitasSecure (comprobar) error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo comprobar la partida.");
  }
  const esReto = partida.modo === "reto";
  const semana = esReto ? await bolitas.semanaBolitas(hoy) : null;
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const accionesRef = db.collection("userActions").doc(uid + "_" + hoy);
  const retoRef = esReto ? db.collection("bolitasRetos").doc(hoy + "_" + uid) : null;
  const semanaRef = esReto ? db.collection("bolitasSemanas").doc(semana + "_" + uid) : null;
  // Fase 3: el reto patrocinado da un cupón de la marca (uno por persona y
  // día: el id del cupón lo asegura) mientras quede cupo; y las métricas.
  const patrocinioRef = esReto ? db.collection("bolitasPatrocinios").doc(hoy) : null;
  const cuponRef = esReto ? db.collection("userCoupons").doc("bolitas_reto_" + hoy + "_" + uid) : null;
  const jugadorRef = db.collection("bolitasJugadores").doc(uid);
  const statsRef = db.collection("bolitasStats").doc(hoy);

  try {
    return await db.runTransaction(async (t) => {
      const [userSnap, accionesSnap, retoSnap, semanaSnap, patrocinioSnap, cuponSnap, jugadorSnap] = await Promise.all([
        t.get(userRef),
        t.get(accionesRef),
        retoRef ? t.get(retoRef) : null,
        semanaRef ? t.get(semanaRef) : null,
        patrocinioRef ? t.get(patrocinioRef) : null,
        cuponRef ? t.get(cuponRef) : null,
        t.get(jugadorRef),
      ]);
      if (!userSnap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = userSnap.data();
      // Sin nombre en la ficha (entró con Google y no completó el perfil): el de su cuenta.
      const nombrePublico = bolitas.nombrePublico(u) || bolitas.nombrePublico({ displayName: context.auth.token.name });

      let reward = 0;
      const ya = u.lastBallSortReward === hoy;
      if (!ya) {
        reward = BALLSORT_REWARD;
        const nuevoSaldo = (u.monedas || 0) + reward;
        t.update(userRef, { monedas: nuevoSaldo, lastBallSortReward: hoy });
        writeLedger(t, uid, { type: "earn", amount: reward, source: "ball_sort_daily", balanceAfter: nuevoSaldo });
      }

      const acciones = accionesSnap.exists ? { ...(accionesSnap.data().actions || {}) } : {};
      acciones[esReto ? "bolitas_reto" : "bolitas_nivel"] = true;
      t.set(accionesRef, { userId: uid, date: hoy, actions: acciones });

      let mejor = false;
      if (esReto) {
        const antes = retoSnap.exists ? retoSnap.data().movimientos : null;
        mejor = antes == null || partida.movimientos < antes;
        if (mejor) {
          const nombre = nombrePublico;
          t.set(retoRef, {
            uid, fecha: hoy, semana, nombre, movimientos: partida.movimientos, tubos: partida.tubos,
            hecho: FieldValue.serverTimestamp(),
          });
          const suma = bolitas.sumarRetoASemana(semanaSnap.exists ? semanaSnap.data() : null, hoy, partida.movimientos);
          t.set(semanaRef, { uid, semana, nombre, ...suma, hecho: FieldValue.serverTimestamp() });
        }
      }

      let cupon = null;
      const patrocinio = esReto && patrocinioSnap.exists ? bolitas.normalizarPatrocinio(patrocinioSnap.data()) : null;
      const entregados = patrocinio ? Number(patrocinioSnap.data().entregados) || 0 : 0;
      if (patrocinio && patrocinio.activo && entregados < patrocinio.cupo && !cuponSnap.exists) {
        cupon = crearCuponBolitas(t, cuponRef, uid, patrocinio.cupon, {
          origen: "bolitas_reto",
          titulo: "Reto del día: " + (patrocinio.marcaNombre || "Las Bolitas de Walito"),
          marcaId: patrocinio.marcaId,
          marcaNombre: patrocinio.marcaNombre,
        });
        t.update(patrocinioRef, { entregados: FieldValue.increment(1) });
      }

      const jugadorAntes = jugadorSnap.exists ? jugadorSnap.data() : null;
      const jugador = bolitas.sumarJugador(jugadorAntes, hoy, partida.nivel || 0, { nombre: nombrePublico, ahora: Date.now() });
      t.set(jugadorRef, jugador);
      // Subió su nivel más alto: el celular vuelve a pedir el top de niveles.
      const record = jugador.nivelMax > ((jugadorAntes && jugadorAntes.nivelMax) || 0);
      t.set(statsRef, esReto
        ? { fecha: hoy, partidas: FieldValue.increment(1), retos: FieldValue.increment(1) }
        : { fecha: hoy, partidas: FieldValue.increment(1), niveles: { [partida.nivel]: FieldValue.increment(1) } },
      { merge: true });

      return { success: true, reward, ya, movimientos: partida.movimientos, mejor, cupon, record };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("registrarPartidaBolitasSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo registrar la partida.");
  }
});

// ── Las Bolitas de Walito: el ranking del reto ──────────────────────────────────
// Hoy (menos movimientos; empate, quien llegó antes) y la semana (más retos;
// empate, menos movimientos en total). Los 20 primeros, con el nombre corto,
// y dónde quedó quien pregunta (si tiene sesión). Se ordena aquí y no con un
// índice: con la cantidad de jugadores de hoy, 1000 filas sobran.
const RANKING_BOLITAS_TOP = 20;
const RANKING_BOLITAS_LEER = 1000;

/**
 * Pone el nombre corto a las filas que no lo guardaron: el de su ficha y, si
 * la ficha no tiene (entró con Google y no completó el perfil), el de su
 * cuenta en Firebase Auth. Sin nombre en ninguno, sale como "Jugador".
 */
async function completarNombresBolitas(filas) {
  const sinNombre = filas.filter((f) => !f.nombre && f.uid);
  if (!sinNombre.length) return;
  const perfiles = await db.getAll(...sinNombre.map((f) => db.collection(PORTAL_USERS_COLLECTION).doc(f.uid)));
  perfiles.forEach((p, k) => { sinNombre[k].nombre = p.exists ? bolitas.nombrePublico(p.data()) : null; });
  const aun = sinNombre.filter((f) => !f.nombre);
  if (!aun.length) return;
  try {
    const { users } = await auth.getUsers([...new Set(aun.map((f) => f.uid))].map((uid) => ({ uid })));
    const porUid = new Map(users.map((u) => [u.uid, u.displayName]));
    aun.forEach((f) => { f.nombre = bolitas.nombrePublico({ displayName: porUid.get(f.uid) }); });
  } catch (e) {
    console.warn("completarNombresBolitas (auth):", e.message);
  }
}

exports.getRankingBolitasSecure = functions.https.onCall(async (data, context) => {
  const uid = context.auth ? context.auth.uid : null;
  const hoy = limaTodayStr();
  try {
    const semana = await bolitas.semanaBolitas(hoy);
    const [diaSnap, semanaSnap] = await Promise.all([
      db.collection("bolitasRetos").where("fecha", "==", hoy).limit(RANKING_BOLITAS_LEER).get(),
      db.collection("bolitasSemanas").where("semana", "==", semana).limit(RANKING_BOLITAS_LEER).get(),
    ]);
    const filas = (snap) => snap.docs.map((d) => {
      const f = d.data();
      return { ...f, hecho: f.hecho && f.hecho.toMillis ? f.hecho.toMillis() : 0 };
    });
    const dia = bolitas.ordenarRankingDia(filas(diaSnap));
    const sem = bolitas.ordenarRankingSemana(filas(semanaSnap));
    await completarNombresBolitas([...dia.slice(0, RANKING_BOLITAS_TOP), ...sem.slice(0, RANKING_BOLITAS_TOP)]);
    const publico = (f, k) => ({
      puesto: k + 1,
      nombre: f.nombre || "Jugador",
      yo: Boolean(uid) && f.uid === uid,
    });
    const puestoDe = (lista) => (uid ? lista.findIndex((f) => f.uid === uid) + 1 || null : null);
    return {
      fecha: hoy,
      semana,
      hoy: dia.slice(0, RANKING_BOLITAS_TOP).map((f, k) => ({ ...publico(f, k), movimientos: f.movimientos })),
      semanal: sem.slice(0, RANKING_BOLITAS_TOP).map((f, k) => ({ ...publico(f, k), completados: f.completados, total: f.total })),
      yo: { hoy: puestoDe(dia), semana: puestoDe(sem), jugadoresHoy: dia.length, jugadoresSemana: sem.length },
    };
  } catch (e) {
    console.error("getRankingBolitasSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo cargar el ranking.");
  }
});

// ── Las Bolitas de Walito: el top de niveles ────────────────────────────────────
// Quién llegó más lejos en los niveles (el nivel más alto que el servidor
// comprobó, en bolitasJugadores/{uid}); empate, quien llegó antes. Los 20
// primeros con el nombre corto, cuántos días jugaron, y dónde va quien
// pregunta. Los jugadores sin nombre guardado lo toman del perfil o de su
// cuenta de Google (completarNombresBolitas).
const TOP_NIVELES_LEER = 500;

exports.getTopBolitasSecure = functions.https.onCall(async (data, context) => {
  const uid = context.auth ? context.auth.uid : null;
  try {
    const col = db.collection("bolitasJugadores");
    const [snap, totalSnap] = await Promise.all([
      col.orderBy("nivelMax", "desc").limit(TOP_NIVELES_LEER).get(),
      col.where("nivelMax", ">", 0).count().get(),
    ]);
    const filas = bolitas.ordenarTopNiveles(snap.docs.map((d) => ({ ...d.data(), uid: d.id })));
    const top = filas.slice(0, RANKING_BOLITAS_TOP);

    await completarNombresBolitas(top);

    let puesto = null;
    let nivelYo = null;
    if (uid) {
      const k = filas.findIndex((f) => f.uid === uid);
      if (k >= 0) {
        puesto = k + 1;
        nivelYo = filas[k].nivelMax;
      } else {
        const mio = await col.doc(uid).get();
        nivelYo = mio.exists ? mio.data().nivelMax || 0 : 0;
        if (nivelYo > 0) puesto = (await col.where("nivelMax", ">", nivelYo).count().get()).data().count + 1;
      }
    }

    return {
      top: top.map((f, k) => ({
        puesto: k + 1,
        nombre: f.nombre || "Jugador",
        nivel: f.nivelMax,
        dias: f.dias || 1,
        yo: Boolean(uid) && f.uid === uid,
      })),
      yo: { puesto, nivel: nivelYo, jugadores: totalSnap.data().count },
    };
  } catch (e) {
    console.error("getTopBolitasSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo cargar el top.");
  }
});

// ── Las Bolitas de Walito: premios del ranking semanal ──────────────────────────
// Cada lunes a las 00:15 (Lima) se premia la semana que terminó, con lo que el
// admin puso en bolitasConfig/premios { activo, puestos: [{ desde, hasta,
// cupon }] }: un cupón (de la marca, si el premio la tiene) a cada puesto. El
// id del cupón (semana + uid) y bolitasPremios/{semana} evitan premiar dos
// veces si la tarea se repite.
async function premiarSemanaBolitas(semana) {
  const marcaRef = db.collection("bolitasPremios").doc(semana);
  if ((await marcaRef.get()).exists) return { semana, ya: true };
  const config = await db.collection("bolitasConfig").doc("premios").get();
  const c = config.exists ? config.data() : null;
  if (!c || c.activo === false || !Array.isArray(c.puestos) || !c.puestos.length) return { semana, sinPremios: true };

  const snap = await db.collection("bolitasSemanas").where("semana", "==", semana).limit(RANKING_BOLITAS_LEER).get();
  const filas = snap.docs.map((d) => {
    const f = d.data();
    return { ...f, hecho: f.hecho && f.hecho.toMillis ? f.hecho.toMillis() : 0 };
  });
  const orden = bolitas.ordenarRankingSemana(filas);
  const entregados = [];
  for (let k = 0; k < orden.length; k += 1) {
    const plantilla = bolitas.premioDePuesto(k + 1, c.puestos);
    if (!plantilla) continue;
    const premio = c.puestos.find((p) => k + 1 >= Number(p.desde) && k + 1 <= Number(p.hasta || p.desde)) || {};
    const ref = db.collection("userCoupons").doc("bolitas_semana_" + semana + "_" + orden[k].uid);
    try {
      await db.runTransaction(async (t) => {
        if ((await t.get(ref)).exists) return;
        crearCuponBolitas(t, ref, orden[k].uid, plantilla, {
          origen: "bolitas_semana",
          titulo: "Puesto " + (k + 1) + " en Las Bolitas de Walito",
          marcaId: premio.marcaId || null,
          marcaNombre: premio.marcaNombre || null,
        });
      });
      entregados.push({ puesto: k + 1, uid: orden[k].uid });
    } catch (e) {
      console.error("premiarSemanaBolitas: no se pudo premiar el puesto", k + 1, e);
    }
  }
  await marcaRef.set({ semana, entregados, jugadores: orden.length, hecho: FieldValue.serverTimestamp() });
  return { semana, entregados: entregados.length };
}

exports.premiarRankingBolitas = onSchedule({
  schedule: "15 0 * * 1",
  timeZone: "America/Lima",
}, async () => {
  const semana = bolitas.semanaAnterior(await bolitas.semanaBolitas(limaTodayStr()));
  const r = await premiarSemanaBolitas(semana);
  console.log("premiarRankingBolitas:", JSON.stringify(r));
});

// ── Las Bolitas de Walito: del juego a la tienda ────────────────────────────────
// Cuenta los toques en una marca o un producto desde el juego (las métricas
// del admin). Sin sesión también: solo suma, no guarda quién fue.
exports.contarClicBolitasSecure = functions.https.onCall(async (data) => {
  const marcaId = typeof (data && data.marcaId) === "string" ? data.marcaId.slice(0, 80) : "";
  const destino = (data && data.destino) === "producto" ? "producto" : "marca";
  const hoy = limaTodayStr();
  const cambios = { fecha: hoy, clics: FieldValue.increment(1), clicsPorDestino: { [destino]: FieldValue.increment(1) } };
  if (marcaId && /^[\w-]+$/.test(marcaId)) cambios.clicsPorMarca = { [marcaId]: FieldValue.increment(1) };
  await db.collection("bolitasStats").doc(hoy).set(cambios, { merge: true });
  return { success: true };
});

// ── Las Bolitas de Walito: el admin ─────────────────────────────────────────────
// Una sola función para /admin/bolitas (solo admin), con `accion`:
//  - guardarPatrocinio { fecha, patrocinio } · borrarPatrocinio { fecha }
//  - guardarMundos { marcas: [{ id, nombre }] } (el orden de las marcas de los mundos)
//  - guardarPremios { activo, puestos }
//  - metricas { dias } → por día (partidas, retos, niveles, clics) y jugadores
//  - premiarSemana { semana } (repetir a mano el premio de una semana)
// Lo que se guarda pasa por las mismas normalizaciones que usa el juego.
exports.adminBolitasSecure = functions.https.onCall(async (data, context) => {
  if (!(await callerIsAdmin(context, ["premios"]))) throw new functions.https.HttpsError("permission-denied", "Solo para administradores.");
  const d = data || {};
  const FECHA = /^\d{4}-\d{2}-\d{2}$/;
  try {
    switch (d.accion) {
      case "guardarPatrocinio": {
        if (!FECHA.test(String(d.fecha))) throw new functions.https.HttpsError("invalid-argument", "Fecha inválida.");
        const p = bolitas.normalizarPatrocinio(d.patrocinio);
        if (!p) throw new functions.https.HttpsError("invalid-argument", "Falta la marca, el cupón o el cupo.");
        const ref = db.collection("bolitasPatrocinios").doc(d.fecha);
        await db.runTransaction(async (t) => {
          const antes = await t.get(ref);
          t.set(ref, {
            ...p, fecha: d.fecha, texto: bolitas.textoCupon(p.cupon, p.marcaNombre),
            entregados: antes.exists ? Number(antes.data().entregados) || 0 : 0, actualizado: FieldValue.serverTimestamp(),
          });
        });
        return { success: true, patrocinio: p };
      }
      case "borrarPatrocinio": {
        if (!FECHA.test(String(d.fecha))) throw new functions.https.HttpsError("invalid-argument", "Fecha inválida.");
        await db.collection("bolitasPatrocinios").doc(d.fecha).delete();
        return { success: true };
      }
      case "guardarMundos": {
        const marcas = (Array.isArray(d.marcas) ? d.marcas : [])
          .filter((m) => m && typeof m.id === "string" && m.id)
          .slice(0, 50)
          .map((m) => ({ id: m.id.slice(0, 80), nombre: String(m.nombre || "").slice(0, 60) }));
        await db.collection("bolitasConfig").doc("mundos").set({ marcas, actualizado: FieldValue.serverTimestamp() });
        return { success: true, marcas };
      }
      case "guardarPremios": {
        const puestos = (Array.isArray(d.puestos) ? d.puestos : []).slice(0, 10).map((p) => ({
          desde: Math.max(1, Math.floor(Number(p.desde)) || 1),
          hasta: Math.max(1, Math.floor(Number(p.hasta || p.desde)) || 1),
          cupon: bolitas.normalizarPlantillaCupon(p.cupon),
          marcaId: typeof p.marcaId === "string" && p.marcaId ? p.marcaId.slice(0, 80) : null,
          marcaNombre: String(p.marcaNombre || "").slice(0, 60) || null,
        })).filter((p) => p.cupon && p.hasta >= p.desde);
        await db.collection("bolitasConfig").doc("premios").set({ activo: d.activo !== false, puestos, actualizado: FieldValue.serverTimestamp() });
        return { success: true, puestos };
      }
      case "metricas": {
        const dias = Math.min(60, Math.max(1, Math.floor(Number(d.dias)) || 14));
        const hoy = limaTodayStr();
        const desde = limaTodayStr(Date.now() - (dias - 1) * 86400000);
        const [statsSnap, jugadoresSnap] = await Promise.all([
          db.collection("bolitasStats").where("fecha", ">=", desde).get(),
          db.collection("bolitasJugadores").where("primerDia", ">=", limaTodayStr(Date.now() - 90 * 86400000)).limit(5000).get(),
        ]);
        const porDia = statsSnap.docs.map((x) => x.data()).sort((a, b) => a.fecha.localeCompare(b.fecha));
        return { success: true, desde, hasta: hoy, porDia, jugadores: bolitas.metricasJugadores(jugadoresSnap.docs.map((x) => x.data()), hoy) };
      }
      case "premiarSemana": {
        if (!FECHA.test(String(d.semana))) throw new functions.https.HttpsError("invalid-argument", "Semana inválida.");
        return { success: true, ...(await premiarSemanaBolitas(d.semana)) };
      }
      default:
        throw new functions.https.HttpsError("invalid-argument", "Acción desconocida.");
    }
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("adminBolitasSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo completar la acción.");
  }
});

// ── Ruleta: elegibilidad, tablero y giro ──────────────────────────────────────
// El sorteo (RNG) y la acreditación son server-side. Desde la configuración por
// días, el servidor además filtra QUÉ premios pueden salir hoy: si eso no
// coincidiera con lo que pinta el cliente, la rueda pararía en un gajo que no es
// el premio ganado. Por eso ambos lados usan ruletaLogic/ruletaModel (espejos).

// Fecha 'YYYY-MM-DD' de Lima dentro de N días (caducidad de los cupones).
function limaFechaEnDias(dias) {
  return limaTodayStr(Date.now() + Number(dias || 0) * 24 * 60 * 60 * 1000);
}

// ¿De qué semana es el giro que le toca a este usuario? null si no tiene ninguno
// pendiente. Centralizado porque lo usan el tablero y el giro.
function semanaDeGiroPendiente(u, reglas) {
  const weekStart = limaWeekStartStr();
  const weekStartAnterior = limaWeekStartStr(Date.now() - 7 * 24 * 60 * 60 * 1000);

  if (reglas.modoDesbloqueo === "dias7") {
    const cuenta = u.weeklyClaimsData && u.weeklyClaimsData.ruleta;
    // Con cuenta: el giro está listo o no. Sin cuenta (aún no alimentó a Walito
    // desde el cambio): lo que le dejaba la regla de antes.
    if (cuenta) return cuenta.listo ? `dias7-${cuenta.listoDesde || "listo"}` : null;
    return semanaDeGiroPendiente(u, Object.assign({}, reglas, { modoDesbloqueo: "racha7" }));
  }

  let semanaPremio;
  if (reglas.modoDesbloqueo === "siempre") {
    // Modo campaña: un giro por semana, sin exigir la racha de 7 días.
    semanaPremio = weekStart;
  } else {
    const weekly = u.weeklyClaimsData || { weekStart: "", daysClaimed: [] };
    const daysCount = weekly.weekStart === weekStart ? (weekly.daysClaimed || []).length : 0;
    semanaPremio = daysCount >= 7 ? weekStart : u.ruletaDisponibleDe;
  }
  if (!semanaPremio) return null;

  // Semana de gracia: el giro ganado sigue disponible la semana siguiente.
  const vigente = semanaPremio === weekStart ||
    (reglas.semanaDeGracia && semanaPremio === weekStartAnterior);
  if (!vigente) return null;
  if (u.lastRuletaSpinWeek === semanaPremio) return null; // ya lo usó

  return semanaPremio;
}

// Lee config + premios y arma el contexto de disponibilidad de HOY.
async function cargarRuleta() {
  const [configSnap, prizesSnap] = await Promise.all([
    db.doc(RULETA_CONFIG_DOC).get(),
    db.collection("ruletaPrizes").get(),
  ]);
  const config = normalizarConfig(configSnap.exists ? configSnap.data() : null);
  const crudos = prizesSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const ctxBase = { hoy: limaTodayStr(), diaSemana: limaNow().getUTCDay() };
  return { config, crudos, ctxBase };
}

// ── Tablero de la ruleta (lo que el cliente debe pintar HOY) ──────────────────
// Devuelve la configuración visual y los premios de hoy SIN las probabilidades
// ni el stock: son datos de negocio que no tienen por qué viajar al navegador.
// (ruletaPrizes sigue siendo de lectura pública en las reglas por compatibilidad
// con el cliente ya desplegado; cuando todos usen este callable se puede cerrar
// a isAdmin() y las probabilidades dejan de estar a la vista.)
exports.getRuletaBoard = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  try {
    const { config, crudos, ctxBase } = await cargarRuleta();
    const userSnap = await db.collection(PORTAL_USERS_COLLECTION).doc(uid).get();
    const u = userSnap.exists ? userSnap.data() : {};
    const ctx = Object.assign({}, ctxBase, { ganados: u.ruletaPremiosGanados || {} });

    const premios = premiosDeHoy(crudos, ctx).map((p) => ({
      id: p.id,
      nombre: p.nombre,
      etiqueta: p.etiqueta,
      tipo: p.tipo,
      color: p.color,
      icono: p.icono,
      texto: textoPremio(p),
    }));

    // Historial propio. `ruletaWins` es de lectura solo para admin (y debe
    // seguir siéndolo: lleva el uid y el correo de todo el mundo), así que el
    // usuario no puede consultar ni sus propios premios desde el cliente. Se le
    // devuelven aquí ya filtrados y sin los datos de nadie más.
    let historial = [];
    try {
      const wins = await db.collection("ruletaWins")
        .where("uid", "==", uid)
        .orderBy("createdAt", "desc")
        .limit(12)
        .get();
      historial = wins.docs.map((d) => {
        const w = d.data();
        return {
          id: d.id,
          texto: w.texto || w.name || "",
          tipo: w.tipo || w.type || "",
          cuponCode: w.cuponCode || null,
          weekStart: w.weekStart || null,
          wonAt: w.wonAt || null,
        };
      });
    } catch (e) {
      // Si falta el índice compuesto, el tablero NO debe caerse: la ruleta es lo
      // importante y el historial es un extra.
      console.warn("getRuletaBoard: no se pudo leer el historial:", e.message);
    }

    return {
      success: true,
      config,
      premios,
      semanaPendiente: semanaDeGiroPendiente(u, config.reglas),
      historial,
      giros: historial.length,
    };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("getRuletaBoard error:", e);
    throw new functions.https.HttpsError("internal", "Error al cargar la ruleta.");
  }
});

// ── Girar la ruleta (RNG server-side) ─────────────────────────────────────────
// La firma se mantiene por compatibilidad; el servidor usa el uid del token y su
// propio estado, no los argumentos del cliente.
exports.spinRuletaSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);

  const { config, crudos, ctxBase } = await cargarRuleta();
  if (!config.activa) {
    throw new functions.https.HttpsError("failed-precondition", "La ruleta está cerrada por ahora.");
  }
  if (crudos.length === 0) {
    throw new functions.https.HttpsError("failed-precondition", "No hay premios configurados.");
  }

  try {
    return await db.runTransaction(async (t) => {
      // ── Lecturas (todas antes de cualquier escritura) ──
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();

      const semanaPremio = semanaDeGiroPendiente(u, config.reglas);
      if (!semanaPremio) {
        // Se distingue "ya giraste" de "no desbloqueada" para que el cliente no
        // tenga que adivinar cuál de las dos es.
        const yaGiro = config.reglas.modoDesbloqueo !== "dias7" && (u.lastRuletaSpinWeek === limaWeekStartStr() ||
          (config.reglas.semanaDeGracia && !!u.ruletaDisponibleDe &&
            u.lastRuletaSpinWeek === u.ruletaDisponibleDe));
        throw new functions.https.HttpsError(
          yaGiro ? "already-exists" : "failed-precondition",
          yaGiro ? "Ya giraste la ruleta de esa semana." : "Ruleta no desbloqueada.");
      }

      const ganados = u.ruletaPremiosGanados || {};
      const ctx = Object.assign({}, ctxBase, { ganados });
      let disponibles = premiosDeHoy(crudos, ctx);
      if (disponibles.length === 0) {
        throw new functions.https.HttpsError("failed-precondition", "Hoy no hay premios disponibles.");
      }

      let elegido = sortearPremio(disponibles, Math.random());
      // Relectura del premio elegido DENTRO de la transacción: el catálogo se leyó
      // fuera y entre medias pudo agotarse el stock o apagarlo el admin.
      const prizeRef = db.collection("ruletaPrizes").doc(elegido.id);
      const prizeSnap = await t.get(prizeRef);
      const fresco = prizeSnap.exists
        ? normalizarPremio(Object.assign({ id: elegido.id }, prizeSnap.data()))
        : null;

      let refPremio = prizeRef;
      let premioReleido = true;
      if (fresco && premioDisponible(fresco, ctx)) {
        elegido = fresco;
      } else {
        premioReleido = false;
        // Se agotó justo ahora: se vuelve a sortear sin él. El segundo sorteo ya
        // no se re-verifica (sería una cadena infinita de lecturas); la carrera es
        // rarísima en una ruleta de un giro por semana.
        disponibles = disponibles.filter((p) => p.id !== elegido.id);
        if (disponibles.length === 0) {
          throw new functions.https.HttpsError("failed-precondition", "Hoy no hay premios disponibles.");
        }
        elegido = sortearPremio(disponibles, Math.random());
        refPremio = db.collection("ruletaPrizes").doc(elegido.id);
      }

      // ── Escrituras ──
      const texto = textoPremio(elegido);
      // Con los 7 días, un giro de la semana pasada (de la regla de lunes a
      // domingo) queda gastado: si el admin vuelve a esa regla, no se gira de más.
      const gastarPendiente = config.reglas.modoDesbloqueo === "dias7";
      const porDias = String(semanaPremio).startsWith("dias7");
      const cuentaAntes = (u.weeklyClaimsData && u.weeklyClaimsData.ruleta) || null;
      const updates = {
        // Con los 7 días la marca es la semana en que se giró (por si el admin
        // pasa a «una por semana» o «lunes a domingo», no se gira dos veces esa semana).
        lastRuletaSpinWeek: porDias ? limaWeekStartStr() : semanaPremio,
        ...(gastarPendiente ? { ruletaDisponibleDe: null } : {}),
        // La cuenta de los 7 días: con esa regla, el giro la vuelve a 0. Con
        // las otras, se gasta el giro guardado (si tenía) pero los días que
        // llevaba se conservan, por si el admin vuelve a los 7 días.
        weeklyClaimsData: Object.assign({ weekStart: limaWeekStartStr(), daysClaimed: [] }, u.weeklyClaimsData || {}, {
          ruleta: config.reglas.modoDesbloqueo === "dias7"
            ? { dias: 0, listo: false, listoDesde: null }
            : { dias: Math.max(0, Math.floor(Number(cuentaAntes && cuentaAntes.dias) || 0)), listo: false, listoDesde: null },
        }),
        // Conteo por premio: sostiene el tope `maxPorUsuario` sin tener que
        // consultar ruletaWins dentro de la transacción.
        ruletaPremiosGanados: Object.assign({}, ganados, {
          [elegido.id]: (Number(ganados[elegido.id]) || 0) + 1,
        }),
      };

      let ruletaEarn = 0;
      if (elegido.tipo === "monedas") {
        ruletaEarn = elegido.monedas;
        updates.monedas = (u.monedas || 0) + ruletaEarn;
      }

      // El cupón ES la entrega de los premios de descuento/producto/envío. Antes
      // estos tipos existían en el admin pero no se acreditaban ni quedaban en
      // ningún sitio que alguien mirase, así que el premio se perdía.
      let cupon = null;
      if (esCupon(elegido.tipo)) {
        const cuponRef = db.collection("userCoupons").doc();
        cupon = {
          id: cuponRef.id,
          code: generateCouponCode(),
          tipo: elegido.tipo,
          titulo: elegido.nombre,
          texto,
          descuentoPct: elegido.descuentoPct,
          descuentoMonto: elegido.descuentoMonto,
          topeDescuento: elegido.topeDescuento,
          productId: elegido.productId,
          productName: elegido.productName,
          expiraEn: limaFechaEnDias(elegido.vigenciaDias),
        };
        t.set(cuponRef, {
          uid,
          origen: "ruleta",
          prizeId: elegido.id,
          code: cupon.code,
          tipo: cupon.tipo,
          titulo: cupon.titulo,
          texto: cupon.texto,
          descuentoPct: cupon.descuentoPct,
          descuentoMonto: cupon.descuentoMonto,
          topeDescuento: cupon.topeDescuento,
          productId: cupon.productId,
          productName: cupon.productName,
          // De una marca: el checkout solo descuenta sus productos.
          brandId: elegido.brandId || null,
          marcaNombre: elegido.brandId ? elegido.marcaNombre || null : null,
          expiraEn: cupon.expiraEn,
          status: "active",
          orderId: null,
          usadoAt: null,
          createdAt: FieldValue.serverTimestamp(),
        });
      }

      // Solo los premios manuales quedan pendientes de que alguien los entregue.
      const premio = {
        id: elegido.id,
        // `name`/`type` se mantienen con los nombres y el valor capitalizado de
        // siempre para no romper al cliente ya desplegado, que compara
        // type === 'Monedas' para lanzar la animación de monedas.
        name: elegido.nombre,
        nombre: elegido.nombre,
        type: elegido.tipo === "monedas" ? "Monedas" : elegido.tipo,
        tipo: elegido.tipo,
        texto,
        amount: elegido.monedas,
        cuponCode: cupon ? cupon.code : null,
        weekStart: semanaPremio,
        wonAt: new Date().toISOString(),
        entregado: elegido.tipo !== "manual",
      };
      updates.lastRuletaPrize = premio;
      t.update(userRef, updates);

      // Cuenta cuántas veces ha salido: sostiene `stockTotal` y, cuando no hay
      // stock definido, le da al admin un contador de "veces ganado".
      // Solo si el premio se releyó dentro de la transacción: en la rama del
      // segundo sorteo no sabemos si su documento sigue existiendo, y un
      // `update` sobre un documento borrado tumbaría la transacción entera,
      // dejando al usuario sin premio por un contador.
      if (premioReleido) {
        t.update(refPremio, { stockUsado: FieldValue.increment(1) });
      }

      t.set(db.collection("ruletaWins").doc(), Object.assign({
        uid,
        email: u.email || null,
        displayName: u.displayName || u.nombres || null,
      }, premio, {
        cuponId: cupon ? cupon.id : null,
        createdAt: FieldValue.serverTimestamp(),
      }));

      if (ruletaEarn > 0) {
        writeLedger(t, uid, {
          type: "earn",
          amount: ruletaEarn,
          source: "ruleta_semanal",
          balanceAfter: updates.monedas,
        });
      }

      return { success: true, prize: Object.assign({}, elegido, { texto }), cupon };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("spinRuletaSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al girar la ruleta.");
  }
});

// ── Recompensa de La Palabra del Día ──────────────────────────────────────────
// Era el único de los cuatro minijuegos que no daba nada: solo puesto en el
// ranking. Las Bolitas dan 2 monedas por ordenar unos tubos y adivinar la
// palabra, que cuesta bastante más, no daba ninguna.
//
// Idempotencia: la marca va en el PERFIL (lastWordleRewardDate), no en el
// documento de la partida. Ese documento lo escribe el cliente, así que si el
// "ya cobrado" viviera ahí bastaría con reescribirlo para volver a cobrar.
const WORDLE_REWARD = 3;          // por acertar
const WORDLE_BONUS_RAPIDO = 1;    // extra si se acierta en 3 intentos o menos
const WORDLE_INTENTOS_RAPIDO = 3;
const WORDLE_MAX_INTENTOS = 6;

exports.claimWordleRewardSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const hoy = limaTodayStr();
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const partidaRef = db.collection("wordle").doc(uid + "_" + hoy);

  try {
    // La palabra oficial del día la escribe solo el admin: sirve para contrastar
    // que la partida guardada es de la palabra de verdad y no de una inventada.
    // Si el admin no configuró la palabra de hoy, el juego la saca de una lista
    // estática con un hash de la fecha. El servidor hace el MISMO cálculo
    // (functions/wordleWords.js es una copia generada de la lista del cliente),
    // así que siempre hay contra qué contrastar. Sin esto, un día sin palabra
    // configurada dejaba pasar cualquier partida inventada.
    const palabraSnap = await db.collection("wordle_daily_words").doc(hoy).get();
    const palabraOficial = String(
      (palabraSnap.exists && palabraSnap.data().word) || palabraDelDia(hoy) || ""
    ).trim().toUpperCase();

    return await db.runTransaction(async (t) => {
      const [userSnap, partidaSnap] = await Promise.all([t.get(userRef), t.get(partidaRef)]);
      if (!userSnap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = userSnap.data();

      if (u.lastWordleRewardDate === hoy) {
        return { success: true, alreadyClaimed: true, reward: 0 };
      }
      if (!partidaSnap.exists) {
        throw new functions.https.HttpsError("failed-precondition", "No hay partida de hoy.");
      }

      const partida = partidaSnap.data();
      if (partida.won !== true) {
        // Perder no se premia: el juego pierde la gracia si da igual acertar.
        return { success: true, reward: 0, motivo: "no_ganada" };
      }

      const intentos = Number(partida.attempts);
      if (!Number.isInteger(intentos) || intentos < 1 || intentos > WORDLE_MAX_INTENTOS) {
        throw new functions.https.HttpsError("failed-precondition", "Partida inválida.");
      }
      const palabraPartida = String(partida.word || "").trim().toUpperCase();
      if (!palabraOficial || palabraPartida !== palabraOficial) {
        throw new functions.https.HttpsError("failed-precondition", "Esa no es la palabra de hoy.");
      }

      const reward = WORDLE_REWARD + (intentos <= WORDLE_INTENTOS_RAPIDO ? WORDLE_BONUS_RAPIDO : 0);
      const nuevoSaldo = (u.monedas || 0) + reward;
      t.update(userRef, { monedas: nuevoSaldo, lastWordleRewardDate: hoy });

      writeLedger(t, uid, {
        type: "earn",
        amount: reward,
        source: "wordle_diario",
        balanceAfter: nuevoSaldo,
      });

      return { success: true, reward, rapido: intentos <= WORDLE_INTENTOS_RAPIDO };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("claimWordleRewardSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al reclamar la recompensa.");
  }
});

// ── Progreso de reto semanal ──────────────────────────────────────────────────
exports.recordChallengeEventSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const actionType = data && data.actionType;
  // H-05: el conteo se FUERZA a 1 por llamada (no se confía en el cliente). La
  // verificación real de que la acción ocurrió debe moverse a triggers server-side
  // (p.ej. onWrite de wishlist/compra/reseña) en Fase 2; hoy esto solo limita el abuso.
  const count = 1;
  if (!actionType) {
    throw new functions.https.HttpsError("invalid-argument", "Falta actionType.");
  }
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const challengeSnap = await db.collection("globals").doc("activeChallenge").get();
  if (!challengeSnap.exists) return { success: true, noActiveChallenge: true };
  const ch = challengeSnap.data();
  if (ch.actionType !== actionType) return { success: true, noMatch: true };

  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();
      let progress = u.weeklyChallengeProgress || {};
      if (progress.challengeId !== ch.challengeId) {
        progress = { challengeId: ch.challengeId, progress: 0, completed: false };
      }
      if (progress.completed) return { success: true, alreadyCompleted: true };

      const newProgress = Math.min((progress.progress || 0) + count, ch.goal);
      const nowCompleted = newProgress >= ch.goal;
      const updates = {
        weeklyChallengeProgress: { challengeId: ch.challengeId, progress: newProgress, completed: nowCompleted },
      };
      let challengeEarn = 0;
      if (nowCompleted) {
        if (ch.rewardType === "kapi_double_3d") {
          updates.activeMultiplier = "kapi_double_3d";
          updates.multiplierExpiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
        } else {
          challengeEarn = Number(ch.rewardCoins) || 0;
          updates.monedas = (u.monedas || 0) + challengeEarn;
        }
      }
      t.update(userRef, updates);
      if (challengeEarn > 0) {
        writeLedger(t, uid, {
          type: "earn",
          amount: challengeEarn,
          source: "reto_semanal_" + ch.challengeId,
          balanceAfter: updates.monedas,
        });
      }
      return { success: true, completed: nowCompleted };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("recordChallengeEventSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al registrar el progreso.");
  }
});

// ── Gastar monedas (canje de catálogo) ────────────────────────────────────────
exports.spendCoinsSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  await primeraCompra.exigirSinPausa(uid);
  const amount = Number(data && data.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "Monto inválido.");
  }
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();
      if ((u.monedas || 0) < amount) {
        throw new functions.https.HttpsError("failed-precondition", "Monedas insuficientes.");
      }
      t.update(userRef, applyDebit(u, amount));
      return { success: true };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("spendCoinsSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al gastar monedas.");
  }
});

// ── Congelar monedas para un pedido (descuento en checkout) ────────────────────
exports.freezeCoinsSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  await primeraCompra.exigirSinPausa(uid);
  const amount = Number(data && data.amount);
  const orderId = data && data.orderId;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "Monto inválido.");
  }
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();
      const history = u.historialMonedasEspera || [];
      // Las monedas del checkout ya las reserva prepareCheckoutPayment con el
      // mismo id de pedido. El navegador sigue llamando aquí después de crear
      // el pedido: sin este corte se descontarían dos veces.
      if (orderId && history.some((e) => e && String(e.orderId) === String(orderId))) {
        return { success: true, yaReservadas: true };
      }
      if ((u.monedas || 0) < amount) {
        throw new functions.https.HttpsError("failed-precondition", "Monedas insuficientes.");
      }
      const debit = applyDebit(u, amount);
      t.update(userRef, {
        ...debit,
        monedasEnEspera: (u.monedasEnEspera || 0) + amount,
        historialMonedasEspera: [
          ...history,
          { orderId: orderId || null, amount, status: "pending", date: new Date().toISOString() },
        ],
      });
      return { success: true };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("freezeCoinsSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al congelar monedas.");
  }
});

// ── Reconciliar monedas en espera (congeladas en checkout) ─────────────────────
// freezeCoinsSecure congela monedas al toque, pero antes NADA las volvía a
// mover de ahí: si el pedido se entregaba, quedaban "en espera" para siempre
// (nunca se confirmaban como gastadas de verdad); si el pedido se cancelaba,
// el cliente las perdía igual (seguían descontadas de `monedas` y nunca
// volvían). Este cron revisa cada pedido con monedas pendientes contra su
// estado real en el ERP:
//   - finalizado/entregado/completado → se gastaron de verdad: se sacan de
//     monedasEnEspera, NO vuelven a monedas (ya se usaron como descuento).
//   - anulado/cancelado → el descuento nunca se aplicó: vuelven a monedas,
//     el cliente no pierde nada.
//   - cualquier otro estado (en producción, por pagar, etc.) → se deja igual,
//     se reintenta en la próxima corrida.
// Mismo vocabulario de estado que claimReferralSecure/estadoCompra.js
// (finalizado/entregado/completado vs anulado/cancelado), para no inventar
// una tercera lectura de "qué significa terminado" en el sistema.
exports.reconciliarMonedasEnEspera = onSchedule("every 60 minutes", async () => {
  const erpDb = getErpDb();
  if (!erpDb) {
    console.warn("reconciliarMonedasEnEspera: ERP_SERVICE_ACCOUNT no configurado; se omite esta corrida.");
    return;
  }

  const usersSnapshot = await db.collection(PORTAL_USERS_COLLECTION)
    .where("monedasEnEspera", ">", 0)
    .get();

  if (usersSnapshot.empty) return;

  let confirmadas = 0;
  let liberadas = 0;
  let usuariosActualizados = 0;

  for (const userDoc of usersSnapshot.docs) {
    const u = userDoc.data() || {};
    const historial = Array.isArray(u.historialMonedasEspera) ? u.historialMonedasEspera : [];

    // 1) Se consulta al ERP FUERA de la transacción (son lecturas a otro
    //    proyecto y pueden tardar): qué pedido pendiente ya se resolvió y cómo.
    const resolucion = {};
    for (const entry of historial) {
      if (!entry || entry.status !== "pending" || !entry.orderId) continue;
      const orderId = String(entry.orderId);
      if (resolucion[orderId]) continue;

      // Un pedido aprobado ya no está en pedidos_web: el ERP lo pasó a
      // `pedidos` con otro número (buscarPedidoPorCodigoWeb). Antes solo se
      // buscaba por el código web y sus monedas quedaban en espera para siempre.
      let orderData = null;
      try {
        const encontrado = await buscarPedidoPorCodigoWeb(erpDb, orderId);
        orderData = encontrado ? encontrado.data : null;
      } catch (e) {
        console.error(`reconciliarMonedasEnEspera: error leyendo pedido ${orderId}:`, e);
        continue; // se reintenta en la próxima corrida
      }
      if (!orderData) {
        // Reserva de un checkout (prepareCheckoutPayment) que nunca se pagó ni
        // se pidió por WhatsApp: a las 48 h se da por abandonada y las monedas
        // vuelven. La intención pasa a "vencida" ANTES, en transacción, para que
        // ya no se pueda cobrar con el descuento.
        const edadMs = Date.now() - Date.parse(entry.date || "");
        if (entry.origen === "checkout" && edadMs > CHECKOUT_RESERVA_VENCE_MS) {
          try {
            const vencio = await db.runTransaction(async (t) => {
              const intentRef = db.collection(CHECKOUT_INTENTS_COLLECTION).doc(orderId);
              const intentSnap = await t.get(intentRef);
              if (intentSnap.exists && intentSnap.data().status !== "prepared") return false;
              if (intentSnap.exists) {
                t.update(intentRef, { status: "vencida", updatedAt: FieldValue.serverTimestamp() });
              }
              return true;
            });
            if (vencio) resolucion[orderId] = "released";
          } catch (e) {
            console.error(`reconciliarMonedasEnEspera: no se pudo vencer la intención ${orderId}:`, e);
          }
        }
        continue; // pedido aún no encontrado en el ERP: reintenta después
      }

      const rawEstado = String(orderData.estadoGeneral || orderData.estado || orderData.status || "")
        .toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
      if (/entreg|finaliz|complet/.test(rawEstado)) resolucion[orderId] = "confirmed";
      else if (/anul|cancel/.test(rawEstado)) resolucion[orderId] = "released";
      // sigue en curso: reintenta después
    }
    if (!Object.keys(resolucion).length) continue;

    // 2) Se aplica en una transacción que RELEE al usuario. Antes se escribía el
    //    historial leído al principio de la corrida: si dos corridas se pisaban
    //    (o un reintento) se devolvían dos veces las monedas de un pedido
    //    anulado, y si el cliente congelaba monedas entre medias, su entrada
    //    nueva se borraba. Ahora solo se tocan entradas que SIGUEN pendientes.
    try {
      const r = await db.runTransaction(async (t) => {
        const fresco = await t.get(userDoc.ref);
        const uf = fresco.exists ? fresco.data() : {};
        const hist = Array.isArray(uf.historialMonedasEspera) ? [...uf.historialMonedasEspera] : [];
        let liberar = 0;
        let confirmar = 0;
        for (let i = 0; i < hist.length; i += 1) {
          const entry = hist[i];
          if (!entry || entry.status !== "pending" || !entry.orderId) continue;
          const estado = resolucion[String(entry.orderId)];
          if (!estado) continue;
          const amount = Number(entry.amount) || 0;
          if (estado === "confirmed") confirmar += amount;
          else liberar += amount;
          hist[i] = { ...entry, status: estado, resolvedAt: new Date().toISOString() };
        }
        if (!confirmar && !liberar) return { confirmar: 0, liberar: 0, cambio: false };
        const update = {
          monedasEnEspera: FieldValue.increment(-(confirmar + liberar)),
          historialMonedasEspera: hist,
        };
        if (liberar > 0) update.monedas = FieldValue.increment(liberar);
        t.update(userDoc.ref, update);
        return { confirmar, liberar, cambio: true };
      });
      if (r.cambio) {
        confirmadas += r.confirmar;
        liberadas += r.liberar;
        usuariosActualizados += 1;
      }
    } catch (e) {
      console.error(`reconciliarMonedasEnEspera: error actualizando usuario ${userDoc.id}:`, e);
    }
  }

  console.log(
    `reconciliarMonedasEnEspera: ${usuariosActualizados} usuarios actualizados. ` +
    `Confirmadas (gastadas de verdad): ${confirmadas}. Liberadas (pedido cancelado): ${liberadas}.`
  );
});

// ── Bono por encuesta (idempotente) ───────────────────────────────────────────
// Bono FIJO por completar la encuesta, una sola vez. El monto lo decide el
// servidor: lo que mande el cliente en `coins` se ignora (antes se confiaba en
// un cálculo del navegador). Las fechas que se cargan en la encuesta se pagan
// aparte, con claimDatesRewardSecure.
// También deja la FECHA en que la completó por primera vez (`surveyCompletedAt`,
// epoch ms) para los reportes del admin. La pone el servidor porque la escritura
// del perfil desde el navegador pasa por las reglas vivas del ERP. Los que la
// llenaron antes de existir este campo se completaron con
// scripts/backfill-fecha-encuesta.js.
exports.grantSurveyRewardSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const reward = SURVEY_REWARD_MAX;
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();
      const fecha = u.hasCompletedSurvey === true && !u.surveyCompletedAt
        ? { surveyCompletedAt: Date.now(), surveyCompletedAtSource: "servidor" }
        : null;
      if (u.surveyRewardClaimed) {
        if (fecha) t.update(userRef, fecha);
        return { success: true, alreadyClaimed: true };
      }
      if (u.hasCompletedSurvey !== true) return { success: true, notEligible: true };
      const newBalance = (u.monedas || 0) + reward;
      const update = {
        monedas: newBalance,
        surveyRewardClaimed: true,
        ...(fecha || {}),
      };
      // Marca al usuario como del esquema nuevo: así claimDatesRewardSecure no le
      // descuenta las 3 fechas que la encuesta vieja ya pagaba.
      if (!Array.isArray(u.datesRewardedIds)) update.datesRewardedIds = [];
      t.update(userRef, update);
      if (reward > 0) {
        writeLedger(t, uid, {
          type: "earn",
          amount: reward,
          source: "encuesta",
          balanceAfter: newBalance,
        });
      }
      return { success: true, reward };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("grantSurveyRewardSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al otorgar el bono.");
  }
});

// ── Monedas por registrar fechas importantes (idempotente) ───────────────────
// El servidor lee las fechas del propio doc del usuario, valida cada una y paga
// 5 monedas por fecha que todavía no cobró, con un tope de por vida (ver
// functions/fechasLogic.js). No recibe parámetros: el cliente no decide nada.
exports.claimDatesRewardSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();
      const { reward, rewardedIds, total } = calcularRecompensaFechas(u);
      const update = { datesRewardedIds: rewardedIds, datesRewardTotal: total };
      if (reward <= 0) {
        // Igual se persiste la marca inicial (usuarios de la encuesta vieja).
        if (!Array.isArray(u.datesRewardedIds)) t.update(userRef, update);
        return { success: true, reward: 0 };
      }
      const newBalance = (u.monedas || 0) + reward;
      update.monedas = newBalance;
      t.update(userRef, update);
      writeLedger(t, uid, {
        type: "earn",
        amount: reward,
        source: "fechas_importantes",
        balanceAfter: newBalance,
      });
      return { success: true, reward };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("claimDatesRewardSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al otorgar las monedas.");
  }
});

// ── Bono por streak de fechas (idempotente) ───────────────────────────────────
exports.claimDatesStreakSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  // El conteo de fechas cubiertas lo mandaba el navegador: bastaba llamar con
  // { uniqueDates: 3 } para cobrar el bono sin los pedidos. Ninguna pantalla lo
  // usa hoy, así que queda cerrado hasta que el servidor cuente los pedidos.
  const uniqueDates = 0;
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();
      if (u.streakBonusReceived) return { success: true, alreadyClaimed: true };
      if (uniqueDates < 3) return { success: true, notEligible: true };
      const newBalance = (u.monedas || 0) + STREAK_DATES_BONUS;
      t.update(userRef, {
        monedas: newBalance,
        streakBonusReceived: true,
      });
      writeLedger(t, uid, {
        type: "earn",
        amount: STREAK_DATES_BONUS,
        source: "streak_fechas",
        balanceAfter: newBalance,
      });
      return { success: true, reward: STREAK_DATES_BONUS };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("claimDatesStreakSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al otorgar el bono.");
  }
});

// ── Referidos: reclamar monedas y ver el pedido ───────────────────────────────
// Regla de negocio (confirmada): % del monto TOTAL del pedido referido, en
// monedas (1 moneda = S/1) — 5% si el pedido es S/200 o menos, 10% si supera
// los S/200 (referidos.calcularRecompensaReferido). El estimado que se muestra
// antes de reclamar usa la misma fórmula (estimateReferralReward en el cliente).
//
// El doc de `referrals` lo puede escribir cualquiera, así que no se confía en
// sus campos: vale el pedido. Tiene que llevar `referido.referralId` igual a
// este referido (lo pone prepareCheckoutPayment) y estar finalizado en el ERP.

// Referido + pedido de quien refirió. Lanza si el referido no es suyo o si el
// pedido no vino de ese enlace.
async function cargarReferidoDelDueno(uid, referralId) {
  const id = String(referralId || "").trim();
  if (!id || id.includes("/")) {
    throw new functions.https.HttpsError("invalid-argument", "Falta referralId.");
  }
  const erpDb = getErpDb();
  const [refSnap, userSnap] = await Promise.all([
    db.collection("referrals").doc(id).get(),
    db.collection(PORTAL_USERS_COLLECTION).doc(uid).get(),
  ]);
  if (!refSnap.exists) throw new functions.https.HttpsError("not-found", "Referido no encontrado.");
  if (!userSnap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
  const r = refSnap.data() || {};
  const u = userSnap.data() || {};
  if (!u.referralCode || r.referrerCode !== u.referralCode) {
    throw new functions.https.HttpsError("permission-denied", "Este referido no le pertenece.");
  }
  if (!r.orderId) {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace todavía no tiene una compra.");
  }
  const pedido = await buscarPedidoPorCodigoWeb(erpDb, r.orderId);
  if (!pedido) {
    throw new functions.https.HttpsError("not-found", "No encontramos esa compra. Puede que se haya eliminado.");
  }
  if (!referidos.pedidoEsDelReferido(pedido.data, id) ||
      pedido.data.referido.referrerCode !== u.referralCode) {
    throw new functions.https.HttpsError("permission-denied", "Esta compra no se hizo con tu enlace.");
  }
  return { id, r, u, pedido, orderId: String(r.orderId) };
}

exports.claimReferralSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const { id: referralId, r, u, pedido, orderId } = await cargarReferidoDelDueno(uid, data && data.referralId);
  const orderData = pedido.data;

  if (r.status === "claimed") {
    throw new functions.https.HttpsError("already-exists", "Ya reclamaste las monedas de este referido.");
  }
  // Compras de tu semana de bienvenida (dan saldo, no monedas) o pagadas con
  // saldo de bienvenida (no dan premio): primeraCompra.registrarPremio.
  if (r.premioModo === "primera_compra") {
    throw new functions.https.HttpsError("failed-precondition", "Esta compra fue durante tu semana de bienvenida: su premio es en saldo, no en monedas.");
  }
  if (r.premioModo === "sin_premio") {
    throw new functions.https.HttpsError("failed-precondition", "Esta compra se pagó con saldo de bienvenida, así que no genera monedas.");
  }
  // No puede referirse a sí mismo (la compra no puede ser del propio referrer).
  const ownOrder = (orderData.userId && orderData.userId === uid) ||
    (orderData.dni && u.dni && String(orderData.dni) === String(u.dni));
  if (ownOrder) {
    throw new functions.https.HttpsError("permission-denied", "No puedes referirte a ti mismo.");
  }
  const estado = referidos.estadoPedidoReferido(orderData, pedido.coleccion);
  if (estado.anulado) {
    throw new functions.https.HttpsError("failed-precondition", "Esta compra se anuló, así que no genera monedas.");
  }
  if (!estado.finalizado) {
    throw new functions.https.HttpsError("failed-precondition",
      "Podrás reclamar cuando el pedido esté entregado. Revisa en qué va con «Ver pedido».");
  }
  // Monto del ERP, NUNCA de referrals/orderTotal (lo puede escribir cualquiera).
  const reward = referidos.premioReferido(r, orderData.montoTotal);
  if (reward <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "Esta compra no genera premio de referido.");
  }

  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const refRef = db.collection("referrals").doc(referralId);
  // Lock GLOBAL por pedido: doc keyed por el código web del pedido.
  const claimRef = db.collection("referralOrderClaims").doc(orderId);
  try {
    return await db.runTransaction(async (t) => {
      const [userSnap, refSnap, claimSnap] = await Promise.all([t.get(userRef), t.get(refRef), t.get(claimRef)]);
      const uf = userSnap.data() || {};
      const rf = refSnap.data() || {};
      if (rf.status === "claimed") {
        throw new functions.https.HttpsError("already-exists", "Ya reclamaste las monedas de este referido.");
      }
      if (String(rf.orderId || "") !== orderId) {
        throw new functions.https.HttpsError("aborted", "El referido cambió. Recarga la página.");
      }
      // Cada compra otorga UN solo premio de referido.
      if (claimSnap.exists) {
        throw new functions.https.HttpsError("already-exists", "Esta compra ya otorgó un premio de referido.");
      }

      const newBalance = (uf.monedas || 0) + reward;
      t.set(claimRef, { uid, referralId, pedidoErp: pedido.id, at: FieldValue.serverTimestamp() });
      t.update(refRef, {
        status: "claimed",
        claimedAt: FieldValue.serverTimestamp(),
        earnedCoins: reward,
        orderTotal: Number(orderData.montoTotal) || 0,
        updatedAt: FieldValue.serverTimestamp(),
      });
      t.update(userRef, {
        monedas: newBalance,
        referralOrdersClaimed: FieldValue.arrayUnion(orderId),
      });
      writeLedger(t, uid, {
        type: "earn",
        amount: reward,
        source: "referido_" + orderId,
        balanceAfter: newBalance,
      });
      return { success: true, earned: reward };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("claimReferralSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al reclamar el referido.");
  }
});

// ── Cada persona que abre un link es un referido propio ───────────────────────
// Antes cada link era UN registro: la segunda persona que lo abría no dejaba
// rastro y su compra no contaba. Ahora cada visitante tiene su propio doc en
// `referrals` (sus 36 h, su compra, su premio). Lo crea el servidor: así el
// visitante con sesión queda identificado de verdad (su uid sale del token) y
// el código se valida contra un dueño real.
//   tipo 'producto': link de un producto (productId) o de la tienda.
//   tipo 'invitacion': link de invitación; si crea una cuenta nueva, ver
//   aceptarInvitacionSecure.
//   shareId: links generados con el sistema anterior (uno por persona); el
//   primero que lo abre lo estrena, los siguientes cuentan aparte (linkId).
function uidCuentaReal(context) {
  const a = context && context.auth;
  if (!a) return null;
  const proveedor = a.token && a.token.firebase && a.token.firebase.sign_in_provider;
  return proveedor === "anonymous" ? null : a.uid;
}
const limpiarId = (v) => {
  const s = String(v || "").trim();
  return s && s.length <= 120 && !s.includes("/") ? s : null;
};

exports.registrarVisitaReferidoSecure = functions.https.onCall(async (data, context) => {
  const dueno = await duenoDeCodigo(data && data.code);
  if (!dueno) return { id: null, motivo: "codigo" };
  const uid = uidCuentaReal(context);
  if (uid && uid === dueno.uid) return { id: null, motivo: "propio" };
  const tipo = data.tipo === "invitacion" ? "invitacion" : "producto";
  const productId = tipo === "producto" ? limpiarId(data.productId) : null;
  const shareId = limpiarId(data.shareId);
  const nombreDueno = referidos.primerNombre(dueno.perfil);
  const ahora = FieldValue.serverTimestamp();

  let visitante = {};
  if (uid) {
    const p = await db.collection(PORTAL_USERS_COLLECTION).doc(uid).get();
    const nombre = p.exists ? referidos.primerNombre(p.data()) : null;
    visitante = { visitanteUid: uid, ...(nombre ? { visitanteNombre: nombre } : {}) };
  }

  // 1) Link generado del sistema anterior que nadie abrió: lo estrena esta persona.
  if (shareId) {
    const ref = db.collection("referrals").doc(shareId);
    const estrenado = await db.runTransaction(async (t) => {
      const s = await t.get(ref);
      const r = s.exists ? s.data() || {} : null;
      if (!r || r.referrerCode !== dueno.code || r.status !== "sent") return false;
      t.update(ref, { status: "clicked", clickedAt: ahora, updatedAt: ahora, tipo, linkId: shareId, ...visitante });
      return true;
    });
    if (estrenado) return { id: shareId, nombre: nombreDueno };
  }

  // 2) La misma cuenta ya abrió este mismo link hace menos de 36 h: es esa visita.
  if (uid) {
    const previas = await db.collection("referrals")
      .where("referrerCode", "==", dueno.code).where("visitanteUid", "==", uid).get();
    const ahoraMs = Date.now();
    const misma = previas.docs.find((d) => {
      const r = d.data() || {};
      const clic = r.clickedAt && r.clickedAt.toMillis ? r.clickedAt.toMillis() : 0;
      return r.status === "clicked" && !r.orderId && (r.tipo || "producto") === tipo &&
        (r.productId || null) === productId && (r.linkId || null) === (shareId || null) &&
        ahoraMs - clic < referidos.VENTANA_REFERIDO_MS;
    });
    if (misma) return { id: misma.id, nombre: nombreDueno };
  }

  // 3) Visita nueva.
  const nueva = await db.collection("referrals").add({
    referrerCode: dueno.code,
    tipo,
    ...(productId ? { productId } : {}),
    ...(shareId ? { linkId: shareId } : {}),
    status: "clicked",
    clickedAt: ahora,
    createdAt: ahora,
    ...visitante,
  });
  return { id: nueva.id, nombre: nombreDueno };
});

// ── Invitación aceptada: cuenta nueva ────────────────────────────────────────
// La llama la tienda cuando quien llegó con un link de invitación ya tiene
// cuenta con DNI y teléfono. Es cuenta nueva si se creó después de abrir el
// link y su DNI y su teléfono no están en otra cuenta ni en pedidos anteriores
// (hay cuentas que comparten DNI: el registro lo revisa en el navegador, pero
// el perfil lo escribe el usuario). Si lo es: 10 monedas de bienvenida y su
// primera compra dentro de 30 días le paga a quien invitó. Si no, el link
// sigue valiendo como uno de producto (36 h).
exports.aceptarInvitacionSecure = functions.https.onCall(async (data, context) => {
  const uid = requireCuentaReal(context);
  const id = limpiarId(data && data.referralId);
  if (!id) throw new functions.https.HttpsError("invalid-argument", "Falta la invitación.");
  const ref = db.collection("referrals").doc(id);
  const snap = await ref.get();
  const r = snap.exists ? snap.data() || {} : null;
  if (!r || r.tipo !== "invitacion") return { aceptada: false, motivo: "no_es_invitacion" };
  if (r.invitadoUid) {
    return r.invitadoUid === uid ? { aceptada: true, yaEstaba: true } : { aceptada: false, motivo: "usada" };
  }
  if (r.invitacionRechazada && r.invitacionRechazada.uid === uid) {
    return { aceptada: false, motivo: r.invitacionRechazada.motivo };
  }

  const rechazar = async (motivo) => {
    await ref.update({ invitacionRechazada: { uid, motivo, at: FieldValue.serverTimestamp() } }).catch(() => {});
    return { aceptada: false, motivo };
  };

  const dueno = await duenoDeCodigo(r.referrerCode);
  if (!dueno || dueno.uid === uid) return rechazar("propia");
  const perfilSnap = await db.collection(PORTAL_USERS_COLLECTION).doc(uid).get();
  const perfil = perfilSnap.exists ? perfilSnap.data() || {} : {};
  const dni = referidos.normDocumento(perfil.dni);
  const telefonos = referidos.variantesTelefono(perfil.phone);
  // Sin DNI o teléfono todavía (p. ej. entró con Google): se vuelve a intentar
  // cuando complete el perfil. No es un rechazo.
  if (!dni || !telefonos.length) return { aceptada: false, pendiente: "perfil" };

  const ya = await db.collection("referrals").where("invitadoUid", "==", uid).limit(1).get();
  if (!ya.empty) return rechazar("ya_invitada");

  const usuario = await admin.auth().getUser(uid);
  const clicMs = r.clickedAt && r.clickedAt.toMillis ? r.clickedAt.toMillis() : 0;
  if (!referidos.cuentaCreadaPorInvitacion({ creadaMs: Date.parse(usuario.metadata.creationTime), clicMs })) {
    return rechazar("cuenta_antigua");
  }
  if (dni === referidos.normDocumento(dueno.perfil.dni) ||
      referidos.variantesTelefono(dueno.perfil.phone).some((t) => telefonos.includes(t))) {
    return rechazar("misma_persona");
  }
  const enOtraCuenta = async (campo, valores) => {
    const q = await db.collection(PORTAL_USERS_COLLECTION).where(campo, "in", valores.slice(0, 10)).get();
    return q.docs.some((d) => d.id !== uid);
  };
  const dnis = [...new Set([dni, String(perfil.dni || "").trim()].filter(Boolean))];
  if (await enOtraCuenta("dni", dnis)) return rechazar("dni_en_otra_cuenta");
  if (await enOtraCuenta("phone", telefonos)) return rechazar("telefono_en_otra_cuenta");
  // Pedidos anteriores con ese DNI o teléfono. Los que hizo ESTA cuenta no
  // cuentan (pudo comprar antes de que se aceptara la invitación).
  const erpDb = getErpDb();
  const deOtraCuenta = (d) => {
    const o = d.data() || {};
    return o.userId !== uid && o.buyerUid !== uid;
  };
  for (const coll of ["pedidos", "pedidos_web", WALA_ORDERS_COLLECTION]) {
    for (const [campo, valores] of [["dni", dnis], ["clienteNumeroDocumento", dnis], ["clienteContacto", telefonos]]) {
      const q = await erpDb.collection(coll).where(campo, "in", valores.slice(0, 10)).limit(10).get();
      if (q.docs.some(deOtraCuenta)) return rechazar("ya_compro");
    }
  }

  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const bono = referidos.BONO_BIENVENIDA_INVITACION;
  const nombre = referidos.primerNombre(perfil);
  const resultado = await db.runTransaction(async (t) => {
    const [s, u, otra] = await Promise.all([
      t.get(ref), t.get(userRef),
      t.get(db.collection("referrals").where("invitadoUid", "==", uid).limit(1)),
    ]);
    const rr = s.data() || {};
    if (rr.invitadoUid || !otra.empty) return { aceptada: rr.invitadoUid === uid, yaEstaba: true };
    const saldo = (Number((u.data() || {}).monedas) || 0) + bono;
    t.update(ref, {
      invitadoUid: uid,
      visitanteUid: uid,
      ...(nombre ? { visitanteNombre: nombre } : {}),
      status: "registered",
      aceptadaAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    t.update(userRef, { monedas: saldo });
    writeLedger(t, uid, { type: "earn", amount: bono, source: "invitacion_bienvenida_" + id, balanceAfter: saldo });
    return { aceptada: true, bono };
  });
  return { ...resultado, nombre: referidos.primerNombre(dueno.perfil) };
});

// Quién invitó: quien llega por un enlace ve "María te invitó a Walá" mientras
// navega y al pagar. Sin sesión (quien abre el link puede no tener cuenta) y
// solo el primer nombre: lo ve únicamente quien tiene el enlace, que es a quien
// esa persona se lo mandó. Las reglas no dejan leer perfiles sin sesión, por
// eso pasa por acá.
exports.invitacionReferidoSecure = functions.https.onCall(async (data) => {
  const id = String((data && data.referralId) || "").trim();
  if (!id || id.includes("/")) return { nombre: null };
  try {
    const snap = await db.collection("referrals").doc(id).get();
    const r = snap.exists ? snap.data() || {} : {};
    if (!r.referrerCode || r.status === "claimed") return { nombre: null };
    const dueno = await db.collection(PORTAL_USERS_COLLECTION)
      .where("referralCode", "==", r.referrerCode).limit(1).get();
    return { nombre: dueno.empty ? null : referidos.primerNombre(dueno.docs[0].data()) };
  } catch (e) {
    console.warn(`invitacionReferidoSecure: ${id}:`, e.message);
    return { nombre: null };
  }
});

// Ranking del mes (Mis Referidos): quiénes cobraron más referidos desde el día
// 1 (hora de Lima). Lo arma el servidor y devuelve solo código, compras y
// monedas: los registros de `referrals` llevan el nombre de quien entró y su
// pedido, así que las reglas ya no dejan que otras cuentas los lean.
exports.rankingReferidosSecure = functions.https.onCall(async (data, context) => {
  requireAuth(context);
  const limaAhora = new Date(Date.now() - 5 * 60 * 60 * 1000);
  const inicioMes = new Date(Date.UTC(limaAhora.getUTCFullYear(), limaAhora.getUTCMonth(), 1, 5));
  const snap = await db.collection("referrals")
    .where("claimedAt", ">=", inicioMes).get();
  const porCodigo = {};
  snap.docs.forEach((d) => {
    const r = d.data() || {};
    if (r.status !== "claimed" || !r.referrerCode) return;
    const fila = porCodigo[r.referrerCode] || (porCodigo[r.referrerCode] = { referrerCode: r.referrerCode, count: 0, coins: 0 });
    fila.count += 1;
    fila.coins += Number(r.earnedCoins) || 0;
  });
  return {
    top: Object.values(porCodigo).sort((a, b) => b.count - a.count || b.coins - a.coins).slice(0, 10),
  };
});

// "Ver pedido" en Mis Referidos: qué compró la persona referida, cuánto y en
// qué etapa va, sin ningún dato suyo (referidos.resumenPedidoReferido).
exports.detalleReferidoSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const { r, pedido } = await cargarReferidoDelDueno(uid, data && data.referralId);
  const resumen = referidos.resumenPedidoReferido(pedido.data, pedido.coleccion);
  return {
    ...resumen,
    premio: referidos.premioReferido(r, resumen.montoTotal),
    reclamado: r.status === "claimed",
  };
});

// ════════════════════════════════════════════════════════════════════════════
// FIDELIZACIÓN DIARIA (Fase 2): check-in, misiones diarias y ledger de lealtad.
// Contrato compartido Fase 2:
//   - 'monedas' = puntos canjeables; 'xp' = experiencia acumulativa (solo sube).
//   - 'loyaltyLedger' (id auto): { uid, type:'earn'|'spend', amount, source,
//     balanceAfter, createdAt }. Escritura solo servidor.
//   - 'missions' (config admin): { title, description, type:'daily', actionKey,
//     rewardPoints, active, order }. `actionKey` es opcional: si está seteado,
//     completeMissionSecure exige que esa acción ya se haya registrado HOY en
//     'userActions' antes de pagar la recompensa (ver más abajo). Si no tiene
//     `actionKey`, la misión sigue siendo de auto-reporte (el cliente la marca
//     él mismo, sin comprobación) — así nacieron todas las misiones antes de
//     esto, y siguen funcionando igual.
//   - 'userMissions' id '<uid>_<YYYY-MM-DD>': { userId, date, items:[{ missionId,
//     completed, claimedAt }] }.
//   - 'userActions' id '<uid>_<YYYY-MM-DD>': { userId, date, actions: {
//     [actionKey]: true } }. La escribe recordMissionActionSecure cuando el
//     cliente hace de verdad la acción (visita una página, agrega un
//     favorito...); completeMissionSecure la lee para no pagar una misión
//     verificable que nunca ocurrió.
//   - 'dailyStreak' = { count, lastDate, freezeTokens }; 'lastCheckInDate'; 'xp'
//     escritos SOLO por el servidor (reglas los bloquean al cliente).
// ════════════════════════════════════════════════════════════════════════════

// ── Helper: escribe una entrada en loyaltyLedger dentro de una transacción ─────
// transaction.set sobre un doc con id auto-generado. createdAt = serverTimestamp.
function writeLedger(transaction, uid, { type, amount, source, balanceAfter }) {
  transaction.set(db.collection("loyaltyLedger").doc(), {
    uid,
    type,
    amount,
    source,
    balanceAfter,
    createdAt: FieldValue.serverTimestamp(),
  });
}

// XP otorgada por cada acción de fidelización (acumulativa, solo sube).
const XP_CHECKIN = 10;
const XP_MISSION = 5;
// Hitos de racha que otorgan bono de monedas en el check-in diario.
const CHECKIN_MILESTONES = { 3: 5, 7: 15, 30: 50 };

// ── XP y regalos de nivel ────────────────────────────────────────────────────
// Devuelve los campos para el usuario ({ xp, nivelesPremiados? }) y, de paso,
// deja en `userCoupons` el regalo de cada nivel alcanzado que no se premió
// (nivelesLogic.regalosPendientes). Solo escribe: va después de las lecturas.
// → { campos, subio: [{ key, nombre }] }
function sumarXp(t, uid, u, ganada) {
  const xp = (Number(u.xp) || 0) + Math.max(0, Number(ganada) || 0);
  const pendientes = niveles.regalosPendientes(xp, u.nivelesPremiados);
  for (const { key, nombre, premio } of pendientes) {
    const base = { uid, code: generateCouponCode(), status: "active", origen: "nivel", nivel: key, createdAt: FieldValue.serverTimestamp() };
    t.set(db.collection("userCoupons").doc(), {
      ...base,
      title: premio.titulo,
      titulo: premio.titulo,
      tipo: premio.tipo,
      texto: textoPremio({ tipo: premio.tipo, nombre: premio.titulo, descuentoPct: premio.descuentoPct || 0, descuentoMonto: 0, topeDescuento: premio.topeDescuento || 0 }),
      descuentoPct: premio.descuentoPct || 0,
      descuentoMonto: 0,
      topeDescuento: premio.topeDescuento || 0,
      productId: null,
      productName: "",
      expiraEn: limaFechaEnDias(niveles.VIGENCIA_REGALO_DIAS),
    });
    if (premio.stickers && PACKS_STICKERS_WHATSAPP.includes(premio.stickers)) {
      // Si ya tenía el pack, la página de cupones muestra uno solo.
      t.set(db.collection("userCoupons").doc(), {
        ...base, code: generateCouponCode(), title: "Stickers de Walito para WhatsApp", titulo: "Stickers de Walito para WhatsApp",
        entrega: "stickers_whatsapp", packId: premio.stickers,
      });
    }
    console.log(`Nivel ${nombre} alcanzado por ${uid}: regalo creado.`);
  }
  const campos = { xp };
  if (pendientes.length) campos.nivelesPremiados = FieldValue.arrayUnion(...pendientes.map((r) => r.key));
  return { campos, subio: pendientes.map(({ key, nombre }) => ({ key, nombre })) };
}

// ── Check-in diario seguro (idempotente por día Lima) ──────────────────────────
// Incrementa la racha si el último check-in fue ayer; la reinicia a 1 si hubo un
// hueco. En hitos (D3=5, D7=15, D30=50) otorga bono de monedas + ledger. Suma XP.
exports.dailyCheckInSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const today = limaTodayStr();
  // "Ayer" en zona Lima: hoy menos 24h, formateado igual que limaTodayStr.
  const yesterday = limaTodayStr(Date.now() - 24 * 60 * 60 * 1000);
  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();

      // Idempotencia por día: si ya hizo check-in hoy, no se altera nada.
      if (u.lastCheckInDate === today) {
        const cur = u.dailyStreak || { count: 0, lastDate: null, freezeTokens: 0 };
        return { streak: cur.count || 0, reward: 0, alreadyCheckedIn: true };
      }

      const prev = u.dailyStreak || { count: 0, lastDate: null, freezeTokens: 0 };
      const continues = prev.lastDate === yesterday;
      const newCount = continues ? (prev.count || 0) + 1 : 1;

      const newStreak = {
        count: newCount,
        lastDate: today,
        freezeTokens: prev.freezeTokens || 0,
      };

      const reward = CHECKIN_MILESTONES[newCount] || 0;
      const currentMonedas = u.monedas || 0;
      const newBalance = currentMonedas + reward;

      const nivel = sumarXp(t, uid, u, XP_CHECKIN);
      const updates = {
        dailyStreak: newStreak,
        lastCheckInDate: today,
        ...nivel.campos,
      };
      if (reward > 0) updates.monedas = newBalance;
      t.update(userRef, updates);

      if (reward > 0) {
        writeLedger(t, uid, {
          type: "earn",
          amount: reward,
          source: "checkin_d" + newCount,
          balanceAfter: newBalance,
        });
      }

      return { streak: newCount, reward, subioDeNivel: nivel.subio };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("dailyCheckInSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al registrar el check-in.");
  }
});

// ── Registra que el cliente hizo de verdad la acción de una misión ─────────────
// Lo llaman las páginas reales (Catálogo de Recompensas, Mis Cupones,
// Minijuegos, agregar a la Lista de Deseos) al entrar/actuar, NO el botón
// "Completar" de Misiones. Idempotente: repetir el mismo actionKey el mismo
// día no cambia nada. Merge manual (leer-fusionar-escribir) en vez de
// set(...,{merge:true}) sobre un mapa anidado, mismo criterio que ya usa
// dailyCheckInSecure con dailyStreak.
exports.recordMissionActionSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const actionKey = data && data.actionKey;
  if (!actionKey || typeof actionKey !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta actionKey.");
  }
  const today = limaTodayStr();
  const ref = db.collection("userActions").doc(uid + "_" + today);
  try {
    await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const actions = snap.exists ? { ...(snap.data().actions || {}) } : {};
      actions[actionKey] = true;
      t.set(ref, { userId: uid, date: today, actions });
    });
    return { success: true };
  } catch (e) {
    console.error("recordMissionActionSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo registrar la acción.");
  }
});

// ── Asegura/devuelve las misiones diarias de hoy ───────────────────────────────
// Si el doc userMissions de hoy no existe, lo crea con las misiones activas
// (type 'daily'). Devuelve { date, items:[{ missionId, title, description,
// rewardPoints, completed, actionKey, verified }] }. `verified` es true si la
// misión no pide ninguna acción (actionKey vacío) o si ya se registró en
// userActions vía recordMissionActionSecure.
exports.getDailyMissionsSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const today = limaTodayStr();
  const docId = uid + "_" + today;
  const umRef = db.collection("userMissions").doc(docId);
  const actionsRef = db.collection("userActions").doc(docId);

  try {
    // Misiones activas diarias, ordenadas por `order`.
    const missionsSnap = await db
      .collection("missions")
      .where("type", "==", "daily")
      .where("active", "==", true)
      .get();
    const missions = missionsSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.order || 0) - (b.order || 0));

    // Crea el doc de hoy si no existe (idempotente por id determinista).
    const [completedMap, actionsSnap] = await Promise.all([
      db.runTransaction(async (t) => {
        const umSnap = await t.get(umRef);
        if (!umSnap.exists) {
          const items = missions.map((m) => ({
            missionId: m.id,
            completed: false,
            claimedAt: null,
          }));
          t.set(umRef, { userId: uid, date: today, items });
          return {};
        }
        const items = umSnap.data().items || [];
        const map = {};
        for (const it of items) map[it.missionId] = !!it.completed;
        return map;
      }),
      actionsRef.get(),
    ]);
    const doneActions = actionsSnap.exists ? (actionsSnap.data().actions || {}) : {};

    const items = missions.map((m) => ({
      missionId: m.id,
      title: m.title || "",
      description: m.description || "",
      rewardPoints: Number(m.rewardPoints) || 0,
      completed: !!completedMap[m.id],
      actionKey: m.actionKey || null,
      verified: m.actionKey ? !!doneActions[m.actionKey] : true,
    }));

    return { date: today, items };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("getDailyMissionsSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al obtener las misiones diarias.");
  }
});

// ── Completar una misión diaria (idempotente) ──────────────────────────────────
// Valida que la misión esté activa, no completada hoy, y -si pide una acción
// verificable (actionKey)- que esa acción ya se haya registrado hoy en
// userActions (recordMissionActionSecure). Marca completed en el doc
// userMissions de hoy; otorga rewardPoints a 'monedas' + XP; escribe ledger.
exports.completeMissionSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const missionId = data && data.missionId;
  if (!missionId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta missionId.");
  }
  const today = limaTodayStr();
  const docId = uid + "_" + today;
  const umRef = db.collection("userMissions").doc(docId);
  const missionRef = db.collection("missions").doc(String(missionId));
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const actionsRef = db.collection("userActions").doc(docId);

  try {
    return await db.runTransaction(async (t) => {
      const [missionSnap, umSnap, userSnap, actionsSnap] = await Promise.all([
        t.get(missionRef),
        t.get(umRef),
        t.get(userRef),
        t.get(actionsRef),
      ]);

      if (!missionSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Misión no encontrada.");
      }
      const mission = missionSnap.data();
      if (mission.active !== true) {
        throw new functions.https.HttpsError("failed-precondition", "La misión no está activa.");
      }
      if (mission.actionKey) {
        const doneActions = actionsSnap.exists ? (actionsSnap.data().actions || {}) : {};
        if (!doneActions[mission.actionKey]) {
          throw new functions.https.HttpsError(
            "failed-precondition",
            "Todavía no hiciste lo que pide esta misión. Hazlo y vuelve a intentar."
          );
        }
      }
      if (!userSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      }
      const u = userSnap.data();

      // Asegura el doc userMissions de hoy si aún no existe.
      let items;
      if (!umSnap.exists) {
        items = [{ missionId: String(missionId), completed: false, claimedAt: null }];
      } else {
        items = (umSnap.data().items || []).map((it) => ({ ...it }));
      }

      let idx = items.findIndex((it) => it.missionId === String(missionId));
      if (idx < 0) {
        items.push({ missionId: String(missionId), completed: false, claimedAt: null });
        idx = items.length - 1;
      }

      // Idempotencia: si ya está completada hoy, no se vuelve a otorgar.
      if (items[idx].completed) {
        return { success: true, alreadyCompleted: true, reward: 0 };
      }

      const reward = Number(mission.rewardPoints) || 0;
      const newBalance = (u.monedas || 0) + reward;

      items[idx].completed = true;
      items[idx].claimedAt = new Date().toISOString();

      if (umSnap.exists) {
        t.update(umRef, { items });
      } else {
        t.set(umRef, { userId: uid, date: today, items });
      }

      const nivel = sumarXp(t, uid, u, XP_MISSION);
      t.update(userRef, {
        monedas: newBalance,
        ...nivel.campos,
      });

      if (reward > 0) {
        writeLedger(t, uid, {
          type: "earn",
          amount: reward,
          source: "mision_" + String(missionId),
          balanceAfter: newBalance,
        });
      }

      return { success: true, reward, subioDeNivel: nivel.subio };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("completeMissionSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al completar la misión.");
  }
});

// ════════════════════════════════════════════════════════════════════════════
// CANJE DE RECOMPENSAS (Fase 2b): catálogo público + cupones server-authoritative.
// Contrato Fase 2b:
//   - 'rewardsCatalog' (lectura pública, escritura admin): { title, description,
//     cost (number, en puntos), value (texto ref), active (bool), order (number),
//     tipo, descuentoPct, descuentoMonto, topeDescuento, productId, productName,
//     vigenciaDias, imageUrl }. `tipo` usa el mismo vocabulario que los premios
//     de la Ruleta (ver ruletaLogic.js / ruletaModel.js).
//   - 'userCoupons' (lectura dueño, escritura solo servidor): { uid, rewardId,
//     title, code, status:'active', createdAt, origen:'recompensa', y —si
//     `tipo` genera cupón (esCupon)— los mismos campos que ya escribe
//     spinRuletaSecure (tipo, titulo, texto, descuentoPct, descuentoMonto,
//     topeDescuento, productId, productName, expiraEn) para que se aplique
//     solo en el checkout. Si `tipo` es 'manual' (o el doc es viejo y no lo
//     trae), el cupón se crea sin `tipo`: el checkout pide canjearlo con un
//     asesor, igual que siempre.
// ════════════════════════════════════════════════════════════════════════════

// ── Helper: genera un code aleatorio de cupón tipo 'WALA-XXXXXX' ────────────────
// 6 caracteres alfanuméricos en mayúsculas (sin O/0/I/1 para evitar confusiones),
// obtenidos de bytes criptográficamente seguros (crypto ya importado arriba).
// Packs de stickers de WhatsApp que traen las apps (public/stickers/packs.json).
const PACKS_STICKERS_WHATSAPP = ["kapi", "adicto"];

function generateCouponCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 símbolos, sin O/0/I/1
  const bytes = crypto.randomBytes(6);
  let suffix = "";
  for (let i = 0; i < 6; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return "WALA-" + suffix;
}

// ── Canjear una recompensa del catálogo (transaccional, server-authoritative) ──
// Lee rewardsCatalog/{rewardId}; valida active y que el usuario tenga monedas
// suficientes (>= cost); descuenta con applyDebit; escribe ledger type 'spend';
// crea un cupón en userCoupons con un code aleatorio 'WALA-XXXXXX'.
// Crear desde la app (wala-mobile): el servidor dibuja los archivos de impresión, las vistas previas y la imagen
// conjunta de una creación con el mismo fabric que la web (crearRender.js) y la deja guardada. canvas y fabric se
// cargan solo aquí, para no hacer más lento el arranque del resto de funciones.
async function descargarFotoPrenda(url) {
  if (!/^https:\/\//i.test(String(url || ''))) throw new functions.https.HttpsError("failed-precondition", "Una foto de la prenda no es válida.");
  const respuesta = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!respuesta.ok) throw new functions.https.HttpsError("unavailable", "No pudimos leer la foto de la prenda. Reintenta.");
  const buffer = Buffer.from(await respuesta.arrayBuffer());
  if (buffer.length > 25 * 1024 * 1024) throw new functions.https.HttpsError("failed-precondition", "La foto de la prenda pesa demasiado.");
  return buffer;
}
exports.generarArchivosCreacionSecure = functions
  .runWith({ memory: "2GB", timeoutSeconds: 300, maxInstances: 5 })
  .https.onCall(async (data, context) => {
    const { generarArchivosCreacion } = require("./crearArchivosServidor");
    const render = require("./crearRender");
    const fail = (message, code = "failed-precondition") => { throw new functions.https.HttpsError(code, message); };
    return generarArchivosCreacion({ uid: context.auth && context.auth.uid, designId: data && data.designId, fail,
      deps: { db, bucket: admin.storage().bucket(), FieldValue, render, descargar: descargarFotoPrenda } });
  });

// Las miniaturas de un borrador de la app, con el mismo dibujo (crearRender.js), como las del autoguardado de la web.
exports.generarMiniaturasBorradorSecure = functions
  .runWith({ memory: "1GB", timeoutSeconds: 60, maxInstances: 5 })
  .https.onCall(async (data, context) => {
    const { generarMiniaturasBorrador } = require("./crearArchivosServidor");
    const render = require("./crearRender");
    const fail = (message, code = "failed-precondition") => { throw new functions.https.HttpsError(code, message); };
    return generarMiniaturasBorrador({ uid: context.auth && context.auth.uid, designId: data && data.designId, fail,
      deps: { db, bucket: admin.storage().bucket(), render, descargar: descargarFotoPrenda } });
  });

// Mis creaciones desde la app: borrar una creación o un "Mi combo" y "Llevar en combo" (crearCuenta.js).
exports.eliminarCreacionSecure = functions.https.onCall(async (data, context) => {
  const { eliminarCreacion } = require("./crearCuenta");
  const fail = (message, code = "failed-precondition") => { throw new functions.https.HttpsError(code, message); };
  return eliminarCreacion({ uid: context.auth && context.auth.uid, designId: data && data.designId, fail,
    deps: { db, bucket: admin.storage().bucket(), FieldValue } });
});
exports.llevarEnComboSecure = functions.https.onCall(async (data, context) => {
  const { llevarEnCombo } = require("./crearCuenta");
  const fail = (message, code = "failed-precondition") => { throw new functions.https.HttpsError(code, message); };
  return llevarEnCombo({ uid: context.auth && context.auth.uid, designId: data && data.designId, comboId: data && data.comboId, fail, deps: { db, FieldValue } });
});

exports.redeemRewardSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  await primeraCompra.exigirSinPausa(uid);
  const rewardId = data && data.rewardId;
  if (!rewardId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta rewardId.");
  }

  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const rewardRef = db.collection("rewardsCatalog").doc(String(rewardId));

  try {
    return await db.runTransaction(async (t) => {
      const [rewardSnap, userSnap] = await Promise.all([t.get(rewardRef), t.get(userRef)]);

      if (!rewardSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Recompensa no encontrada.");
      }
      const reward = rewardSnap.data();
      if (reward.active !== true) {
        throw new functions.https.HttpsError("failed-precondition", "La recompensa no está disponible.");
      }
      if (!userSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      }
      const u = userSnap.data();

      // Stickers de WhatsApp: un pack conocido y una sola vez por persona.
      const esStickers = reward.tipo === "stickers_whatsapp";
      const packId = esStickers ? String(reward.packId || "") : "";
      if (esStickers) {
        if (!PACKS_STICKERS_WHATSAPP.includes(packId)) {
          throw new functions.https.HttpsError("failed-precondition", "Este pack de stickers no está disponible.");
        }
        const ya = await t.get(db.collection("userCoupons")
          .where("uid", "==", uid).where("entrega", "==", "stickers_whatsapp").where("packId", "==", packId).limit(1));
        if (!ya.empty) {
          throw new functions.https.HttpsError("already-exists", "Ya tienes estos stickers: añádelos a WhatsApp desde la app de Walá, en Mis cupones.");
        }
      } else if (reward.unaVezPorPersona === true) {
        // Una sola vez por persona (lo marca el admin): cuenta cualquier canje
        // de esta recompensa, también los de antes de encender la opción.
        const ya = await t.get(db.collection("userCoupons")
          .where("uid", "==", uid).where("rewardId", "==", String(rewardId)).limit(1));
        if (!ya.empty) {
          throw new functions.https.HttpsError("already-exists", "Ya canjeaste esta recompensa: es una sola vez por persona. La tienes en Mis cupones.");
        }
      }

      // Costo SERVER-AUTHORITATIVE: se toma del catálogo, no del cliente.
      const cost = Number(reward.cost);
      if (!Number.isFinite(cost) || cost <= 0) {
        throw new functions.https.HttpsError("failed-precondition", "Costo de recompensa inválido.");
      }

      const currentMonedas = u.monedas || 0;
      if (currentMonedas < cost) {
        throw new functions.https.HttpsError("failed-precondition", "Monedas insuficientes.");
      }

      // Descuento FIFO + saldo global (applyDebit de economyLogic).
      const debit = applyDebit(u, cost);
      t.update(userRef, debit);
      const balanceAfter = currentMonedas - cost;

      writeLedger(t, uid, {
        type: "spend",
        amount: cost,
        source: "reward_" + String(rewardId),
        balanceAfter,
      });

      // Crea el cupón (id auto) con un code aleatorio. Si la recompensa tiene un
      // `tipo` que la Ruleta ya sabe convertir en cupón (descuento, envío
      // gratis, producto...), se escriben los mismos campos que spinRuletaSecure
      // para que este cupón se aplique solo en el checkout. Las recompensas
      // 'manual' (o viejas, sin `tipo`) no llevan esos campos: el checkout las
      // sigue tratando como "canjéalo con un asesor" (motivoRechazo).
      const code = generateCouponCode();
      const couponRef = db.collection("userCoupons").doc();
      const cuponBase = {
        uid,
        rewardId: String(rewardId),
        title: reward.title || "",
        code,
        status: "active",
        origen: "recompensa",
        createdAt: FieldValue.serverTimestamp(),
      };
      if (esCupon(reward.tipo)) {
        Object.assign(cuponBase, {
          tipo: reward.tipo,
          titulo: reward.title || "",
          // textoPremio hace .toFixed() sobre descuentoMonto/topeDescuento sin
          // comprobar que sean número: un campo ausente (doc viejo o parcial)
          // tiraría la transacción entera, así que se defaultean a 0 aquí.
          texto: textoPremio({
            tipo: reward.tipo,
            nombre: reward.title,
            descuentoPct: reward.descuentoPct || 0,
            descuentoMonto: reward.descuentoMonto || 0,
            topeDescuento: reward.topeDescuento || 0,
            productName: reward.productName,
            marcaNombre: reward.brandId ? reward.marcaNombre : "",
          }),
          // De una marca: el checkout solo descuenta sus productos.
          brandId: reward.brandId || null,
          marcaNombre: reward.brandId ? reward.marcaNombre || null : null,
          descuentoPct: reward.descuentoPct || 0,
          descuentoMonto: reward.descuentoMonto || 0,
          topeDescuento: reward.topeDescuento || 0,
          productId: reward.productId || null,
          productName: reward.productName || "",
          expiraEn: limaFechaEnDias(reward.vigenciaDias || 30),
        });
      }
      if (esStickers) {
        // Se entrega en la app de Android ("Añadir a WhatsApp"): la app avisa
        // con stickersAgregadosSecure y el canje queda entregado.
        Object.assign(cuponBase, { entrega: "stickers_whatsapp", packId, titulo: reward.title || "" });
      }
      t.set(couponRef, cuponBase);

      return { success: true, coupon: { rewardId: String(rewardId), code } };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("redeemRewardSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al canjear la recompensa.");
  }
});

// ── Canjes del catálogo de recompensas (admin) ───────────────────────────────
// userCoupons solo lo lee su dueño, así que el panel ve los canjes por aquí.
// Los que se entregan a mano (tipo 'manual': sin `tipo` en el cupón, como el
// pack de stickers) quedan "por entregar" hasta que alguien del equipo los
// marca entregados: el cupón pasa a 'used' y el cliente lo ve como usado.
function nombreCompletoDePerfil(p) {
  const v = [p.displayName, p.clienteNombre, p.name, p.nombre]
    .map((x) => String(x == null ? "" : x).trim())
    .find((x) => x && !x.includes("@"));
  return v || "";
}
const msDeTimestamp = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() : null);

/*
 * El embudo de los popups en personas (admin): vieron, cerraron, tocaron,
 * abrieron la encuesta y cumplieron. Con la encuesta se cruza el clic con la
 * cuenta (surveyCompletedAt en los 7 días siguientes), porque la conversión
 * del navegador se pierde. Solo lee: analytics_events y los perfiles.
 */
exports.embudoPopupsSecure = functions.https.onCall(async (data, context) => {
  if (!(await callerIsAdmin(context, ["campanas"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede ver los resultados de los popups.");
  }
  const ids = [...new Set((Array.isArray(data && data.ids) ? data.ids : []).map(String).filter(Boolean))].slice(0, 30);
  if (!ids.length) return { embudos: {} };
  const config = (await db.collection("storeConfig").doc("popups").get()).data() || {};
  const objetivoDe = new Map((Array.isArray(config.popups) ? config.popups : []).map((p) => [String(p && p.id), p && p.objetivo]));
  const eventosDe = async (popupId, type) => {
    const snap = await db.collection("analytics_events")
      .where("type", "==", type)
      .where("eventData.popupId", "==", popupId)
      .select("uid", "anonymousId", "clientTsMs")
      .get();
    return snap.docs.map((d) => {
      const x = d.data() || {};
      return { uid: x.uid || null, anonymousId: x.anonymousId || null, ts: Number(x.clientTsMs) || 0 };
    });
  };
  // ¿Abrió la encuesta en los 7 días después de su clic? (page_view de la ruta, por cuenta o aparato)
  const abrioEncuesta = async (c) => {
    const campo = c.uid ? "uid" : "anonymousId";
    const valor = c.uid || c.anonymousId;
    if (!valor) return false;
    const snap = await db.collection("analytics_events")
      .where("type", "==", "page_view")
      .where("path", "==", popupsEmbudo.RUTA_ENCUESTA)
      .where(campo, "==", valor)
      .select("clientTsMs")
      .limit(50)
      .get();
    return snap.docs.some((d) => popupsEmbudo.dentro(Number((d.data() || {}).clientTsMs), c.ts));
  };
  const embudos = {};
  for (const id of ids) {
    const objetivo = objetivoDe.get(id) || "";
    const [vistas, cierres, clics, conversiones] = await Promise.all(
      ["popup_view", "popup_close", "popup_click", "popup_conversion"].map((t) => eventosDe(id, t)),
    );
    const abrieron = new Set();
    const completoEn = new Map();
    if (objetivo === "encuesta") {
      const clicDe = [...popupsEmbudo.primerosClics(clics).entries()].slice(0, 400);
      const uids = [...new Set(clicDe.map(([, c]) => c.uid).filter(Boolean))];
      for (let i = 0; i < uids.length; i += 100) {
        const refs = uids.slice(i, i + 100).map((u) => db.collection(PORTAL_USERS_COLLECTION).doc(String(u)));
        const snaps = await db.getAll(...refs, { fieldMask: ["surveyCompletedAt", "hasCompletedSurvey"] });
        snaps.forEach((sn) => {
          const p = sn.exists ? sn.data() || {} : {};
          const t = msDeTimestamp(p.surveyCompletedAt) || Number(p.surveyCompletedAt) || 0;
          if (p.hasCompletedSurvey && t) completoEn.set(sn.id, t);
        });
      }
      for (let i = 0; i < clicDe.length; i += 20) {
        const tanda = clicDe.slice(i, i + 20);
        const res = await Promise.all(tanda.map(([, c]) => abrioEncuesta(c).catch(() => false)));
        tanda.forEach(([p], k) => { if (res[k]) abrieron.add(p); });
      }
    }
    embudos[id] = popupsEmbudo.embudoDePopup({ eventos: { vistas, cierres, clics, conversiones }, objetivo, abrieron, completoEn });
  }
  return { embudos };
});

/*
 * Las cuentas principales del panel (Configuración › Equipo): las que tienen
 * la marca de admin en la cuenta (claim `admin: true`, la fuente de verdad que
 * leen las reglas y el servidor). No están en adminRoles, así que la lista del
 * equipo no las veía. Solo para admins; solo lee (Auth en tandas de 1000).
 */
exports.cuentasPrincipalesSecure = functions.https.onCall(async (_data, context) => {
  if (!(await callerIsAdmin(context, []))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede ver el equipo.");
  }
  const cuentas = [];
  let pagina;
  do {
    const r = await auth.listUsers(1000, pagina);
    r.users.forEach((u) => {
      const c = u.customClaims || {};
      if (c.admin === true) {
        cuentas.push({
          uid: u.uid,
          correo: String(u.email || "").toLowerCase(),
          nombre: u.displayName || "",
          rol: c.role || "superadmin",
          deshabilitada: Boolean(u.disabled),
          ultimoIngreso: u.metadata && u.metadata.lastSignInTime ? new Date(u.metadata.lastSignInTime).toISOString() : null,
        });
      }
    });
    pagina = r.pageToken;
  } while (pagina);
  return { cuentas };
});

exports.canjesRecompensasSecure = functions.https.onCall(async (_data, context) => {
  if (!(await callerIsAdmin(context, ["premios"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede ver los canjes.");
  }
  const snap = await db.collection("userCoupons").where("origen", "==", "recompensa").get();
  const cupones = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const uids = [...new Set(cupones.map((c) => c.uid).filter(Boolean))];
  const perfiles = new Map();
  for (let i = 0; i < uids.length; i += 100) {
    const refs = uids.slice(i, i + 100).map((u) => db.collection(PORTAL_USERS_COLLECTION).doc(String(u)));
    const snaps = await db.getAll(...refs);
    snaps.forEach((s) => { if (s.exists) perfiles.set(s.id, s.data() || {}); });
  }
  const canjes = cupones.map((c) => {
    const p = perfiles.get(c.uid) || {};
    return {
      id: c.id,
      code: c.code || "",
      titulo: c.title || c.titulo || "",
      rewardId: c.rewardId || "",
      tipo: c.tipo || null,
      entrega: c.entrega || null,
      packId: c.packId || null,
      status: c.status || "active",
      orderId: c.orderId || null,
      expiraEn: c.expiraEn || null,
      creadoMs: msDeTimestamp(c.createdAt),
      usadoMs: msDeTimestamp(c.usadoAt),
      entregadoMs: msDeTimestamp(c.entregadoAt),
      entregadoPor: c.entregadoPor || "",
      cliente: {
        uid: c.uid || "",
        nombre: nombreCompletoDePerfil(p),
        telefono: String(p.phone || "").trim(),
        email: String(p.email || "").trim(),
      },
    };
  }).sort((a, b) => (b.creadoMs || 0) - (a.creadoMs || 0));
  return { canjes };
});

// La app de Android añadió el pack a WhatsApp: el canje queda entregado. Solo
// el dueño del cupón; repetirlo no hace nada (puede volver a añadirlo en otro
// teléfono, el pack sigue siendo suyo).
exports.stickersAgregadosSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const id = limpiarId(data && data.couponId);
  if (!id) throw new functions.https.HttpsError("invalid-argument", "Falta el cupón.");
  const ref = db.collection("userCoupons").doc(id);
  return db.runTransaction(async (t) => {
    const s = await t.get(ref);
    const c = s.exists ? s.data() || {} : null;
    if (!c || c.uid !== uid || c.entrega !== "stickers_whatsapp") {
      throw new functions.https.HttpsError("not-found", "Esos stickers no son tuyos.");
    }
    if (c.status === "used") return { entregado: true, yaEstaba: true };
    t.update(ref, { status: "used", entregadoAt: FieldValue.serverTimestamp(), entregadoPor: "app" });
    return { entregado: true };
  });
});

// Marcar entregado (o deshacerlo) un canje que se entrega a mano.
exports.entregarCanjeSecure = functions.https.onCall(async (data, context) => {
  if (!(await callerIsAdmin(context, ["premios"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede marcar canjes.");
  }
  const id = limpiarId(data && data.id);
  if (!id) throw new functions.https.HttpsError("invalid-argument", "Falta el canje.");
  const entregado = !(data && data.entregado === false);
  const ref = db.collection("userCoupons").doc(id);
  return db.runTransaction(async (t) => {
    const s = await t.get(ref);
    const c = s.exists ? s.data() || {} : null;
    if (!c || c.origen !== "recompensa") throw new functions.https.HttpsError("not-found", "Ese canje no existe.");
    if (c.tipo) {
      throw new functions.https.HttpsError("failed-precondition", "Este cupón lo usa el cliente en el carrito: no se entrega a mano.");
    }
    if (entregado) {
      if (c.status === "used") return { entregado: true, yaEstaba: true };
      t.update(ref, {
        status: "used",
        entregadoAt: FieldValue.serverTimestamp(),
        entregadoPor: String((context.auth.token && context.auth.token.email) || context.auth.uid),
      });
      return { entregado: true };
    }
    if (c.status !== "used") return { entregado: false, yaEstaba: true };
    t.update(ref, { status: "active", entregadoAt: FieldValue.delete(), entregadoPor: FieldValue.delete() });
    return { entregado: false };
  });
});

// ════════════════════════════════════════════════════════════════════════════
// CUPONES EN EL CHECKOUT
// ----------------------------------------------------------------------------
// Un cupón sin forma de aplicarse no es un premio. Hasta ahora `userCoupons`
// solo guardaba un código: el checkout no lo miraba y el único descuento que
// entendía era el de monedas.
//
// Reparto de confianza (el mismo que ya tienen las monedas):
//   - El VALOR del cupón sale del documento del cupón, nunca del cliente.
//   - La BASE sobre la que se aplica se recalcula leyendo productos_wala cuando
//     todos los ítems del carrito son de catálogo (el caso normal). Si el
//     carrito trae productos personalizados —cuyo precio final no está en el
//     catálogo— se usa el subtotal del cliente y el techo es `topeDescuento`.
//   - El cupón es de un solo uso y se marca dentro de una transacción.
// ════════════════════════════════════════════════════════════════════════════

// Regla de envío del checkout (espejo de CheckoutPage.jsx: gratis desde S/100).
// Si allí cambia, aquí también: es lo que vale un cupón de envío gratis.
const ENVIO_ESTANDAR = 15;
const ENVIO_GRATIS_DESDE = 100;

// Busca el cupón por código para este usuario. Devuelve { ref, cupon } o null.
async function buscarCupon(uid, code, lector) {
  const codigo = String(code || "").trim().toUpperCase();
  if (!codigo) return null;
  const q = db.collection("userCoupons")
    .where("uid", "==", uid)
    .where("code", "==", codigo)
    .limit(1);
  const snap = await (lector ? lector.get(q) : q.get());
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { ref: doc.ref, cupon: Object.assign({ id: doc.id }, doc.data()) };
}

// Motivo por el que un cupón no se puede usar, o null si está bien.
function motivoRechazo(cupon) {
  if (!cupon) return "Ese código no existe o no es tuyo.";
  if (cupon.status === "used" || cupon.orderId) return "Ese cupón ya se usó.";
  if (cupon.expiraEn && cupon.expiraEn < limaTodayStr()) return "Ese cupón ya venció.";
  if (!cupon.tipo) {
    // Los cupones del catálogo de recompensas se crearon sin tipo ni valor: son
    // un comprobante de canje, no hay nada que descontar automáticamente.
    return "Ese cupón se canjea con un asesor, no en el carrito.";
  }
  return null;
}

/**
 * Calcula cuánto descuenta un cupón sobre este carrito.
 * items = [{ productId, qty, precio, personalizado }]. `precio` y
 * `personalizado` solo se usan si el ítem no se puede valorar con el catálogo.
 * Devuelve { descuento, envioGratis, base, exacta, aviso }.
 */
async function calcularDescuentoCupon(cupon, datos) {
  const items = Array.isArray(datos.items) ? datos.items : [];
  const subtotalCliente = Math.max(0, Number(datos.subtotal) || 0);
  // Subtotal de los productos SIN rebajar por monedas. Es el que decide el envío
  // gratis. Si un cliente viejo no lo manda, se cae al de siempre.
  const subtotalProductos = Math.max(0, Number(datos.subtotalProductos) || subtotalCliente);

  // 1) Revalorar el carrito con los precios del catálogo.
  const ids = [...new Set(items.map((it) => String(it.productId || "")).filter(Boolean))];
  const snaps = ids.length > 0
    ? await db.getAll(...ids.map((id) => db.collection("productos_wala").doc(id)))
    : [];
  const precioPorId = new Map();
  const marcaPorId = new Map();
  snaps.forEach((snap) => {
    if (!snap.exists) return;
    const precio = precioDeCatalogo(snap.data());
    if (precio !== null) precioPorId.set(snap.id, precio);
    if (snap.data().brandId) marcaPorId.set(snap.id, String(snap.data().brandId));
  });

  let subtotalCatalogo = 0;
  let todosValorados = items.length > 0;
  for (const it of items) {
    const qty = Math.max(1, Number(it.qty) || 1);
    const precio = precioPorId.get(String(it.productId || ""));
    // Un producto personalizado cuesta más que el de catálogo (el diseño se cobra
    // aparte), así que su precio real no se puede reconstruir aquí.
    if (precio === undefined || it.personalizado) {
      todosValorados = false;
      continue;
    }
    subtotalCatalogo += precio * qty;
  }

  // 2) Base del descuento. Exacta si todo el carrito es de catálogo.
  const exacta = todosValorados;
  let base = exacta ? subtotalCatalogo : subtotalCliente;

  // 2b) Cupón de una marca (Las Bolitas de Walito: el reto patrocinado y los
  // premios del ranking): solo cuentan los productos de catálogo de esa marca
  // (los personalizados no, su precio no se puede rehacer aquí). Sin ninguno
  // en el carrito, no descuenta. Los cupones sin brandId no cambian.
  if (cupon.brandId) {
    let baseMarca = 0;
    for (const it of items) {
      const id = String(it.productId || "");
      if (it.personalizado || marcaPorId.get(id) !== String(cupon.brandId)) continue;
      const precio = precioPorId.get(id);
      if (precio !== undefined) baseMarca += precio * Math.max(1, Number(it.qty) || 1);
    }
    if (baseMarca <= 0) {
      // ¿Hay de esa marca pero personalizados? Su precio no se puede rehacer aquí.
      const soloPersonalizados = items.some((it) => it.personalizado && marcaPorId.get(String(it.productId || "")) === String(cupon.brandId));
      return {
        descuento: 0, envioGratis: false, base: 0, exacta, topeCupon: null,
        aviso: soloPersonalizados
          ? "Este cupón es para productos de " + (cupon.marcaNombre || "una marca") + " de la tienda (no vale en los personalizados)."
          : "Este cupón es para productos de " + (cupon.marcaNombre || "una marca") + ": añade alguno al carrito para usarlo.",
      };
    }
    base = baseMarca;
  }

  // 2c) El tope del cupón: uno de una marca o de un producto descuenta como
  // mucho lo que esa marca deja pagar con monedas en ESAS líneas (Admin →
  // Marcas). Si no, usaba el margen de las otras marcas del carrito. Lo aplica
  // repartoTopeCupon (al validar lo usa el carrito; al pagar, el servidor).
  let topeCupon = null;
  const productoDelCupon = ["producto_descuento", "producto_gratis"].includes(cupon.tipo) ? String(cupon.productId || "") : "";
  const marcaDelTope = cupon.brandId ? String(cupon.brandId) : (productoDelCupon ? marcaPorId.get(productoDelCupon) || null : null);
  if (cupon.brandId || (productoDelCupon && cupon.tipo === "producto_descuento")) {
    let marcaDoc = null;
    if (marcaDelTope) {
      const sm = await db.collection("tienda_brands").doc(marcaDelTope).get();
      marcaDoc = sm.exists ? sm.data() || {} : null;
    }
    const tope = topeDeMarca(marcaDoc);
    let suma = 0;
    if (cupon.brandId) {
      for (const it of items) {
        const id = String(it.productId || "");
        if (it.personalizado || marcaPorId.get(id) !== String(cupon.brandId)) continue;
        const precio = precioPorId.get(id);
        const cantidad = Math.max(1, Number(it.qty) || 1);
        if (precio !== undefined) suma += monedasDeLinea({ importe: precio * cantidad, cantidad, tope });
      }
    } else {
      // Descuento en un producto: sobre una unidad, como el cupón.
      const precio = precioPorId.get(productoDelCupon);
      if (precio !== undefined) suma = monedasDeLinea({ importe: precio, cantidad: 1, tope });
    }
    topeCupon = Math.floor(suma + 1e-9);
  }

  let descuento = 0;
  let envioGratis = false;
  let aviso = null;

  switch (cupon.tipo) {
    case "descuento": {
      const pct = Math.max(0, Math.min(100, Number(cupon.descuentoPct) || 0));
      const monto = Math.max(0, Number(cupon.descuentoMonto) || 0);
      descuento = pct > 0 ? (base * pct) / 100 : monto;
      const tope = Math.max(0, Number(cupon.topeDescuento) || 0);
      if (pct > 0 && tope > 0 && descuento > tope) {
        descuento = tope;
        aviso = "El descuento llega al máximo de S/ " + tope.toFixed(2) + ".";
      }
      break;
    }
    case "producto_descuento":
    case "producto_gratis": {
      const productId = String(cupon.productId || "");
      const enCarrito = items.find((it) => String(it.productId || "") === productId);
      if (!enCarrito) {
        return {
          descuento: 0,
          envioGratis: false,
          base,
          exacta,
          aviso: "Este cupón es para " + (cupon.productName || "un producto concreto") +
            ": añádelo al carrito para poder usarlo.",
        };
      }
      const precio = precioPorId.get(productId);
      if (precio === undefined) {
        return {
          descuento: 0, envioGratis: false, base, exacta,
          aviso: "Ese producto ya no está disponible.",
        };
      }
      // Siempre sobre UNA unidad: si no, un cupón de producto gratis con 10
      // unidades en el carrito se llevaría las diez.
      descuento = cupon.tipo === "producto_gratis"
        ? precio
        : (precio * Math.max(0, Math.min(100, Number(cupon.descuentoPct) || 0))) / 100;
      break;
    }
    case "envio_gratis": {
      // Vale lo que costaría el envío de este pedido, que puede ser cero.
      //
      // El umbral se mide sobre el SUBTOTAL DE LOS PRODUCTOS, igual que el
      // carrito y el checkout (ver src/constants/envio.js). Antes se medía sobre
      // el subtotal ya rebajado por las monedas, porque el checkout hacía lo
      // mismo; eso hacía que gastar monedas quitara el envío gratis, así que se
      // corrigieron los tres a la vez.
      //
      // Se prefiere el subtotal de catálogo cuando el carrito se pudo revalorar
      // entero (no depende de lo que diga el cliente); si no, el que manda el
      // checkout sin rebajar. Lo que se puede ganar mintiendo sigue acotado al
      // precio de un envío.
      const baseEnvio = exacta ? subtotalCatalogo : subtotalProductos;
      const envio = baseEnvio > ENVIO_GRATIS_DESDE ? 0 : ENVIO_ESTANDAR;
      envioGratis = true;
      descuento = envio;
      // Decirle que guarde el cupon, no solo que no sirve ahora: es un premio y
      // gastarlo en un pedido que ya lleva el envio gratis seria tirarlo.
      if (envio === 0) {
        aviso = "Tu pedido ya tiene envío gratis. Guarda el cupón para otro pedido: " +
          "si lo aplicas ahora lo gastas sin descontar nada.";
      }
      break;
    }
    default:
      descuento = 0;
  }

  // Nunca puede dejar el pedido en negativo. El envío se queda fuera del tope:
  // no sale del subtotal, así que un carrito de S/10 con envío gratis descuenta
  // los S/15 del envío enteros.
  descuento = envioGratis
    ? Math.max(0, Math.min(descuento, ENVIO_ESTANDAR))
    : Math.max(0, Math.min(descuento, base));
  return { descuento: +descuento.toFixed(2), envioGratis, base: +base.toFixed(2), exacta, aviso, topeCupon };
}

// ── Validar un cupón (no lo consume) ──────────────────────────────────────────
exports.validarCuponSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  await primeraCompra.exigirSinPausa(uid, { cupones: true });
  try {
    const encontrado = await buscarCupon(uid, data && data.code);
    const motivo = motivoRechazo(encontrado && encontrado.cupon);
    if (motivo) throw new functions.https.HttpsError("failed-precondition", motivo);

    const cupon = encontrado.cupon;
    const calculo = await calcularDescuentoCupon(cupon, data || {});
    return {
      success: true,
      descuento: calculo.descuento,
      envioGratis: calculo.envioGratis,
      aviso: calculo.aviso,
      // De una marca o un producto: el carrito lo usa para no pasar el tope de esas líneas.
      topeCupon: calculo.topeCupon,
      cupon: {
        code: cupon.code,
        tipo: cupon.tipo,
        titulo: cupon.titulo || "",
        texto: cupon.texto || "",
        expiraEn: cupon.expiraEn || null,
      },
    };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("validarCuponSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al validar el cupón.");
  }
});

// ── Canjear un cupón (lo consume, de un solo uso) ─────────────────────────────
// Idempotente por pedido: si se reintenta con el mismo orderId no falla ni
// descuenta dos veces (el checkout puede reintentar tras un fallo de red).
exports.canjearCuponSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const orderId = data && data.orderId ? String(data.orderId) : null;
  if (!orderId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el pedido.");
  }

  try {
    // El cálculo lee productos y no puede ir dentro de la transacción después de
    // escribir, así que se hace antes; el valor del cupón no cambia por ello.
    const previo = await buscarCupon(uid, data && data.code);
    const motivoPrevio = motivoRechazo(previo && previo.cupon);
    if (motivoPrevio && !(previo && previo.cupon && previo.cupon.orderId === orderId)) {
      throw new functions.https.HttpsError("failed-precondition", motivoPrevio);
    }
    const calculo = await calcularDescuentoCupon(previo.cupon, data || {});

    return await db.runTransaction(async (t) => {
      const snap = await t.get(previo.ref);
      if (!snap.exists) {
        throw new functions.https.HttpsError("not-found", "Ese cupón ya no existe.");
      }
      const cupon = snap.data();
      // Reintento del mismo pedido: se devuelve lo ya aplicado sin tocar nada.
      if (cupon.orderId === orderId) {
        return { success: true, descuento: Number(cupon.descuentoAplicado) || 0, repetido: true };
      }
      const motivo = motivoRechazo(Object.assign({ id: previo.cupon.id }, cupon));
      if (motivo) throw new functions.https.HttpsError("failed-precondition", motivo);

      t.update(previo.ref, {
        status: "used",
        orderId,
        // Lo que de verdad pudo descontar: un cupón de una marca o de un
        // producto no pasa el tope de esas líneas (topeCupon).
        descuentoAplicado: calculo.topeCupon === null || calculo.topeCupon === undefined || ["producto_gratis"].includes(cupon.tipo)
          ? calculo.descuento
          : Math.min(calculo.descuento, calculo.topeCupon),
        usadoAt: FieldValue.serverTimestamp(),
      });
      return { success: true, descuento: calculo.descuento, repetido: false };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("canjearCuponSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al canjear el cupón.");
  }
});

// ════════════════════════════════════════════════════════════════════════════
// CHECKOUT MULTI-VENDEDOR (Fase 3): order + subOrders server-authoritative.
// Recalcula precios leyendo productos_wala/{productId} (NUNCA confía en el cliente),
// agrupa por vendorId, calcula comisión/payout por vendedor y crea la orden con sus
// subórdenes en una sola transacción. NO procesa pago real (eso es Fase 3 externa).
// Colecciones: orders (con reglas), subOrders, shippingZones, payouts.
// ════════════════════════════════════════════════════════════════════════════

// ── Helpers internos: validación de items y recálculo server-authoritative ─────
// Factorizados para ser reutilizados por createOrderWithSubordersSecure y
// createCheckoutPreferenceSecure (mismo recálculo: lee productos_wala, agrupa por
// vendorId, comisión por vendors/{id}.commissionPct, envío por shippingZones/{id}.cost).

// Normaliza data.items -> Map(productId -> qty) y devuelve { qtyByProduct, shippingZoneId }.
function normalizeOrderInput(data) {
  const rawItems = data && Array.isArray(data.items) ? data.items : null;
  if (!rawItems || rawItems.length === 0) {
    throw new functions.https.HttpsError("invalid-argument", "Se requiere al menos un ítem.");
  }
  const qtyByProduct = new Map();
  for (const it of rawItems) {
    const productId = it && it.productId != null ? String(it.productId) : null;
    const qty = Number(it && it.qty);
    if (!productId) {
      throw new functions.https.HttpsError("invalid-argument", "Cada ítem requiere productId.");
    }
    if (!Number.isInteger(qty) || qty <= 0) {
      throw new functions.https.HttpsError("invalid-argument", "Cantidad inválida para " + productId + ".");
    }
    qtyByProduct.set(productId, (qtyByProduct.get(productId) || 0) + qty);
  }
  const shippingZoneId = data && data.shippingZoneId != null ? String(data.shippingZoneId) : null;
  return { qtyByProduct, shippingZoneId };
}

// Dentro de una transacción t: lee productos/vendors/shippingZone (TODAS las lecturas
// antes que cualquier escritura), recalcula precios, agrupa por vendorId y construye
// las subórdenes + totales para una orden con id orderId / comprador buyerUid.
// Devuelve { totals, subOrderRefs, subOrderDocs, subOrderSummaries } SIN escribir nada;
// el llamador decide qué escribir y con qué status.
async function buildOrderInTransaction(t, { qtyByProduct, shippingZoneId, orderId, buyerUid }) {
  const productIds = Array.from(qtyByProduct.keys());

  // 1) Lee TODOS los productos primero (regla de Firestore: lecturas antes que escrituras).
  const productRefs = productIds.map((id) => db.collection("productos_wala").doc(id));
  const shippingRef = shippingZoneId
    ? db.collection("shippingZones").doc(shippingZoneId)
    : null;

  const productSnaps = await Promise.all(productRefs.map((ref) => t.get(ref)));
  const shippingSnap = shippingRef ? await t.get(shippingRef) : null;

  // 2) Recalcula precios server-side y agrupa por vendorId.
  const groups = new Map(); // vendorId -> { vendorId, nicheId, items[], vendorSubtotal }
  const vendorIds = new Set();

  for (let i = 0; i < productIds.length; i++) {
    const productId = productIds[i];
    const snap = productSnaps[i];
    if (!snap.exists) {
      throw new functions.https.HttpsError("not-found", "Producto no encontrado: " + productId + ".");
    }
    const p = snap.data();
    const vendorId = p.vendorId;
    if (!vendorId) {
      throw new functions.https.HttpsError("failed-precondition", "El producto " + productId + " no tiene vendedor.");
    }

    // Misma regla que checkout y cupones: una oferta vacía no vale cero.
    const unitPrice = precioDeCatalogo(p);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new functions.https.HttpsError("failed-precondition", "Precio inválido para " + productId + ".");
    }

    const qty = qtyByProduct.get(productId);
    const lineTotal = unitPrice * qty;

    vendorIds.add(vendorId);
    let g = groups.get(vendorId);
    if (!g) {
      g = { vendorId, nicheId: p.nicheId || null, items: [], vendorSubtotal: 0 };
      groups.set(vendorId, g);
    }
    g.items.push({
      productId,
      name: p.name || "",
      qty,
      unitPrice: +unitPrice.toFixed(2),
    });
    g.vendorSubtotal += lineTotal;
  }

  // 3) Lee los vendors (para commissionPct) dentro de la transacción.
  const vendorIdList = Array.from(vendorIds);
  const vendorSnaps = await Promise.all(
    vendorIdList.map((vid) => t.get(db.collection("vendors").doc(String(vid))))
  );
  const commissionPctByVendor = new Map();
  for (let i = 0; i < vendorIdList.length; i++) {
    const vSnap = vendorSnaps[i];
    const pct = vSnap.exists ? Number(vSnap.data().commissionPct) : 0;
    commissionPctByVendor.set(vendorIdList[i], Number.isFinite(pct) ? pct : 0);
  }

  // 4) Envío server-authoritative desde shippingZones.
  const shipping = shippingSnap && shippingSnap.exists
    ? Number(shippingSnap.data().cost) || 0
    : 0;

  // 5) Construye subórdenes + totales (sin escribir).
  let subtotal = 0;
  let commissionTotal = 0;
  const subOrderRefs = [];
  const subOrderDocs = [];
  const subOrderSummaries = [];

  for (const g of groups.values()) {
    const vendorSubtotal = +g.vendorSubtotal.toFixed(2);
    const commissionPct = commissionPctByVendor.get(g.vendorId) || 0;
    const commissionAmount = +(vendorSubtotal * commissionPct / 100).toFixed(2);
    const vendorPayoutAmount = +(vendorSubtotal - commissionAmount).toFixed(2);

    subtotal += vendorSubtotal;
    commissionTotal += commissionAmount;

    const subRef = db.collection("subOrders").doc();
    const subDoc = {
      orderId,
      buyerUid,
      vendorId: g.vendorId,
      nicheId: g.nicheId || null,
      items: g.items,
      vendorSubtotal,
      commissionPct,
      commissionAmount,
      vendorPayoutAmount,
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
    };
    subOrderRefs.push(subRef);
    subOrderDocs.push(subDoc);
    subOrderSummaries.push({
      id: subRef.id,
      vendorId: g.vendorId,
      vendorSubtotal,
      commissionPct,
      commissionAmount,
      vendorPayoutAmount,
    });
  }

  subtotal = +subtotal.toFixed(2);
  commissionTotal = +commissionTotal.toFixed(2);
  const total = +(subtotal + shipping).toFixed(2);

  const totals = { subtotal, shipping, commissionTotal, total };

  return { totals, subOrderRefs, subOrderDocs, subOrderSummaries };
}

// ── Crear orden con subórdenes (transaccional, server-authoritative) ───────────
// items = [{ productId, qty }]. Por cada producto lee productos_wala/{productId}
// (precio = salePrice si < price, si no price; toma vendorId, nicheId, name).
// Agrupa por vendorId; por vendedor: vendorSubtotal = Σ(precio*qty),
// commissionPct = vendors/{vendorId}.commissionPct||0,
// commissionAmount = +(vendorSubtotal*commissionPct/100).toFixed(2),
// vendorPayoutAmount = +(vendorSubtotal - commissionAmount).toFixed(2).
// shipping = shippingZones/{shippingZoneId}.cost||0 (si se pasó).
exports.createOrderWithSubordersSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);

  const { qtyByProduct, shippingZoneId } = normalizeOrderInput(data);

  try {
    return await db.runTransaction(async (t) => {
      const orderRef = db.collection("orders").doc();
      const orderId = orderRef.id;

      // Recálculo server-authoritative (lecturas antes que escrituras dentro de t).
      const { totals, subOrderRefs, subOrderDocs, subOrderSummaries } =
        await buildOrderInTransaction(t, {
          qtyByProduct,
          shippingZoneId,
          orderId,
          buyerUid: uid,
        });

      // Escribe order + subOrders (todas las escrituras al final).
      t.set(orderRef, {
        buyerUid: uid,
        status: "pending",
        totals,
        subOrderIds: subOrderRefs.map((r) => r.id),
        createdAt: FieldValue.serverTimestamp(),
      });
      for (let i = 0; i < subOrderRefs.length; i++) {
        t.set(subOrderRefs[i], subOrderDocs[i]);
      }

      return { orderId, totals, subOrders: subOrderSummaries };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("createOrderWithSubordersSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al crear la orden.");
  }
});

// ════════════════════════════════════════════════════════════════════════════
// SPLIT DE PAGO — Mercado Pago marketplace (Perú). Fase 3.
// ────────────────────────────────────────────────────────────────────────────
// createCheckoutPreferenceSecure: recalcula el carrito server-side (misma lógica que
// createOrderWithSubordersSecure), crea orders/{orderId} con status 'pending_payment'
// + subOrders, y devuelve un init_point de Mercado Pago (o uno simulado en local).
// confirmPaymentSecure: marca la orden como 'paid' y genera los payouts (idempotente).
// mercadoPagoWebhook: en producción, dispara confirmPayment desde la notificación de MP.
// ════════════════════════════════════════════════════════════════════════════

// Lógica compartida: marca orders/{orderId}='paid' (solo si era 'pending_payment') y
// crea un doc en 'payouts' por cada subOrder. Idempotente: si ya está 'paid', no
// duplica. Lecturas (order + subOrders) ANTES que escrituras, todo en una transacción.
async function confirmPaymentForOrder(orderId) {
  const oid = orderId != null ? String(orderId) : null;
  if (!oid) {
    throw new functions.https.HttpsError("invalid-argument", "Se requiere orderId.");
  }

  return await db.runTransaction(async (t) => {
    // 1) LECTURAS primero.
    const orderRef = db.collection("orders").doc(oid);
    const orderSnap = await t.get(orderRef);
    if (!orderSnap.exists) {
      throw new functions.https.HttpsError("not-found", "Orden no encontrada: " + oid + ".");
    }
    const order = orderSnap.data();

    // Idempotencia: si ya está pagada, no duplica payouts.
    if (order.status === "paid") {
      return { orderId: oid, status: "paid", payoutsCreated: 0, alreadyPaid: true };
    }
    // Solo se confirma desde 'pending_payment' (o 'pending' por compatibilidad).
    if (order.status !== "pending_payment" && order.status !== "pending") {
      throw new functions.https.HttpsError(
        "failed-precondition",
        "La orden no está pendiente de pago (status actual: " + order.status + ")."
      );
    }

    // Lee las subOrders de esta orden (dentro de la transacción, antes de escribir).
    const subSnap = await t.get(
      db.collection("subOrders").where("orderId", "==", oid)
    );

    // 2) ESCRITURAS.
    const payoutRefs = [];
    subSnap.forEach((doc) => {
      const sub = doc.data();
      const payoutRef = db.collection("payouts").doc();
      payoutRefs.push({
        ref: payoutRef, data: {
          vendorId: sub.vendorId,
          orderId: oid,
          subOrderId: doc.id,
          amount: sub.vendorPayoutAmount,
          status: "pending",
          createdAt: FieldValue.serverTimestamp(),
        }
      });
    });

    t.update(orderRef, {
      status: "paid",
      paidAt: FieldValue.serverTimestamp(),
    });
    for (const p of payoutRefs) {
      t.set(p.ref, p.data);
    }

    return { orderId: oid, status: "paid", payoutsCreated: payoutRefs.length, alreadyPaid: false };
  });
}

// ── createCheckoutPreferenceSecure({ items, shippingZoneId }) ──────────────────
exports.createCheckoutPreferenceSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);

  const { qtyByProduct, shippingZoneId } = normalizeOrderInput(data);

  let orderId;
  let totals;
  try {
    const res = await db.runTransaction(async (t) => {
      const orderRef = db.collection("orders").doc();
      const oid = orderRef.id;

      // Mismo recálculo server-authoritative (lecturas antes que escrituras).
      const { totals: tot, subOrderRefs, subOrderDocs } =
        await buildOrderInTransaction(t, {
          qtyByProduct,
          shippingZoneId,
          orderId: oid,
          buyerUid: uid,
        });

      // Orden con status 'pending_payment' (a la espera del pago en Mercado Pago).
      t.set(orderRef, {
        buyerUid: uid,
        status: "pending_payment",
        totals: tot,
        subOrderIds: subOrderRefs.map((r) => r.id),
        createdAt: FieldValue.serverTimestamp(),
      });
      for (let i = 0; i < subOrderRefs.length; i++) {
        t.set(subOrderRefs[i], subOrderDocs[i]);
      }

      return { orderId: oid, totals: tot };
    });
    orderId = res.orderId;
    totals = res.totals;
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("createCheckoutPreferenceSecure (order) error:", e);
    throw new functions.https.HttpsError("internal", "Error al crear la preferencia de pago.");
  }

  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN;

  // Sin token (emulador/local): NO se llama a Mercado Pago; init_point simulado.
  if (!accessToken) {
    return { orderId, init_point: "/pago-demo/" + orderId, simulated: true };
  }

  // Con token: crea la preferencia real en Mercado Pago con split (marketplace_fee).
  try {
    const backBase = process.env.MP_BACK_URL_BASE || "";
    const body = {
      items: [
        {
          title: "Pedido Wala",
          quantity: 1,
          unit_price: totals.total,
          currency_id: "PEN",
        },
      ],
      marketplace_fee: totals.commissionTotal,
      external_reference: orderId,
      back_urls: {
        success: backBase + "/pago-exito/" + orderId,
        failure: backBase + "/pago-error/" + orderId,
        pending: backBase + "/pago-pendiente/" + orderId,
      },
      notification_url: process.env.MP_WEBHOOK_URL || undefined,
    };

    const resp = await fetch("https://api.mercadopago.com/checkout/preferences", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + accessToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      console.error("Mercado Pago preferences error:", resp.status, errText);
      throw new functions.https.HttpsError("internal", "Mercado Pago rechazó la preferencia.");
    }

    const pref = await resp.json();
    return { orderId, init_point: pref.init_point, simulated: false };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("createCheckoutPreferenceSecure (MP) error:", e);
    throw new functions.https.HttpsError("internal", "Error al contactar a Mercado Pago.");
  }
});

// ── confirmPaymentSecure({ orderId }) ──────────────────────────────────────────
// Marca la orden como 'paid' y genera los payouts pendientes. Idempotente.
// En PRODUCCIÓN lo dispararía el webhook de Mercado Pago; en local simula el pago OK.
exports.confirmPaymentSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const orderId = data && data.orderId != null ? String(data.orderId) : null;

  // Marcar una orden como pagada sin comprobar ningún pago solo lo puede hacer un
  // admin (pruebas del marketplace). Antes cualquier cuenta confirmaba su propia
  // orden y generaba payouts sin haber pagado. El pago real lo confirma
  // mercadoPagoWebhook consultando a Mercado Pago.
  if (!(await callerIsAdmin(context))) {
    throw new functions.https.HttpsError("permission-denied",
      "El pago se confirma automáticamente cuando Mercado Pago lo aprueba.");
  }

  // ── S-3: Verificación de propiedad detrás de flag (SEGURO POR DEFECTO) ──────
  // Con process.env.ENFORCE_PAYMENT_OWNERSHIP !== 'true' (default) el comportamiento
  // es EXACTAMENTE el de hoy: cualquier usuario autenticado puede confirmar. Cuando
  // el dueño active el flag, se exige que el uid autenticado sea el `buyerUid` de la
  // orden (o un admin). Así un usuario no puede confirmar el pago de una orden ajena
  // y disparar payouts indebidos.
  if (process.env.ENFORCE_PAYMENT_OWNERSHIP === "true") {
    try {
      const orderSnap = await db.collection("orders").doc(String(orderId)).get();
      if (!orderSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Orden no encontrada.");
      }
      const order = orderSnap.data() || {};
      const isOwner = order.buyerUid && order.buyerUid === uid;
      const isAdmin = await callerIsAdmin(context);
      if (!isOwner && !isAdmin) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Solo el dueño de la orden (o un administrador) puede confirmar este pago."
        );
      }
    } catch (e) {
      if (e instanceof functions.https.HttpsError) throw e;
      // Fallo al leer la orden con el flag activo: se FALLA CERRADO (no se confirma).
      console.error("confirmPaymentSecure S-3: fallo al verificar propiedad:", e);
      throw new functions.https.HttpsError("internal", "No se pudo verificar la propiedad de la orden.");
    }
  }

  try {
    return await confirmPaymentForOrder(orderId);
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("confirmPaymentSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al confirmar el pago.");
  }
});

// ── mercadoPagoWebhook (onRequest, opcional) ───────────────────────────────────
// Recibe notificaciones de Mercado Pago. Ante un 'payment' aprobado, resuelve la
// orden por external_reference y reutiliza confirmPaymentForOrder. Verificación básica.
exports.mercadoPagoWebhook = functions.https.onRequest(async (req, res) => {
  try {
    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }

    const body = req.body || {};
    const type = body.type || body.topic || (req.query && req.query.type);

    // Solo nos interesan notificaciones de pago.
    if (type !== "payment") {
      return res.status(200).send("ignored");
    }

    const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN;
    const paymentId =
      (body.data && body.data.id) ||
      body["data.id"] ||
      (req.query && (req.query["data.id"] || req.query.id));

    if (!paymentId) {
      return res.status(200).send("no payment id");
    }

    // Sin token no podemos verificar el pago contra Mercado Pago.
    if (!accessToken) {
      console.warn("mercadoPagoWebhook: sin MERCADOPAGO_ACCESS_TOKEN, no se puede verificar.");
      return res.status(200).send("no token");
    }

    // Verificación básica: consulta el pago real a Mercado Pago.
    const payResp = await fetch("https://api.mercadopago.com/v1/payments/" + paymentId, {
      headers: { "Authorization": "Bearer " + accessToken },
    });
    if (!payResp.ok) {
      console.error("mercadoPagoWebhook: error consultando pago", payResp.status);
      return res.status(200).send("payment lookup failed");
    }
    const payment = await payResp.json();

    if (payment.status !== "approved") {
      return res.status(200).send("not approved");
    }

    const orderId = payment.external_reference;
    if (!orderId) {
      return res.status(200).send("no external_reference");
    }

    await confirmPaymentForOrder(orderId);
    return res.status(200).send("ok");
  } catch (e) {
    console.error("mercadoPagoWebhook error:", e);
    // 200 para evitar reintentos infinitos de MP ante errores no recuperables.
    return res.status(200).send("error handled");
  }
});

// ════════════════════════════════════════════════════════════════════════════
// FIDELIZACIÓN AVANZADA (Fase 5): cofre diario + segmentación RFM + ofertas flash.
// Contrato Fase 5:
//   - openDailyChestSecure (callable, requireAuth): cofre diario idempotente por
//     día Lima (campo lastChestDate). Recompensa 5..20 monedas DETERMINISTA
//     (derivada de uid+fecha, NUNCA Math.random porque rompe la repetibilidad y la
//     trazabilidad del ledger). writeLedger 'earn' source 'cofre_diario'.
//   - computeSegmentsSecure (callable, SOLO admin): segmentación RFM sobre 'orders'
//     con status 'paid'. Escribe portal_clientes_users/{uid}.segment.
//   - 'flashOffers' (lectura pública, escritura admin): { title, productId?,
//     discountPct (number), startsAt, endsAt, active (bool), order (number) }.
// ════════════════════════════════════════════════════════════════════════════

// Rango de la recompensa del cofre diario (ambos inclusive).
const CHEST_MIN_REWARD = 5;
const CHEST_MAX_REWARD = 20;

// ── Recompensa determinista del cofre (uid + fecha Lima) ───────────────────────
// Se deriva de un hash SHA-256 de `uid|fecha`, NO de Math.random (que rompería la
// idempotencia y haría irreproducible el valor ante reintentos del cliente o del
// emulador). Mapea el hash a [CHEST_MIN_REWARD, CHEST_MAX_REWARD].
function chestRewardFor(uid, dateStr) {
  const span = CHEST_MAX_REWARD - CHEST_MIN_REWARD + 1; // 5..20 -> 16 valores
  const digest = crypto.createHash("sha256").update(uid + "|" + dateStr).digest();
  // Toma 4 bytes como entero sin signo y reduce al rango.
  const n = digest.readUInt32BE(0);
  return CHEST_MIN_REWARD + (n % span);
}

// ── Cofre diario seguro (idempotente por día Lima) ─────────────────────────────
// Si lastChestDate == hoy(Lima) -> { alreadyOpened:true }. Si no, acredita una
// recompensa determinista 5..20, fija lastChestDate=hoy, escribe ledger y devuelve
// { reward, monedas:balanceAfter }. Transaccional (lee el user antes de escribir).
exports.openDailyChestSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const today = limaTodayStr();
  try {
    return await db.runTransaction(async (t) => {
      const snap = await t.get(userRef);
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = snap.data();

      // Idempotencia por día: si ya abrió el cofre hoy, no se altera nada.
      if (u.lastChestDate === today) {
        return { alreadyOpened: true, monedas: u.monedas || 0 };
      }

      const reward = chestRewardFor(uid, today);
      const newBalance = (u.monedas || 0) + reward;

      t.update(userRef, {
        monedas: newBalance,
        lastChestDate: today,
      });

      writeLedger(t, uid, {
        type: "earn",
        amount: reward,
        source: "cofre_diario",
        balanceAfter: newBalance,
      });

      return { reward, monedas: newBalance };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("openDailyChestSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al abrir el cofre diario.");
  }
});

// ── Segmentación RFM (SOLO admin) ──────────────────────────────────────────────
// Lee 'orders' con status 'paid', agrupa por buyerUid y calcula:
//   frequency = #pedidos pagados, monetary = Σ totals.total,
//   recency = días desde el createdAt más reciente.
// Asigna segment a portal_clientes_users/{uid}:
//   'vip'       -> monetary alto (>= VIP_MONETARY) o frequency >= 3
//   'activo'    -> frequency >= 1 y recency <= RISK_DAYS
//   'en_riesgo' -> tiene pedidos pero recency > RISK_DAYS
//   'nuevo'     -> usuario registrado sin pedidos pagados
// Devuelve { processed, counts:{ vip, activo, en_riesgo, nuevo } }.
const RFM_VIP_MONETARY = 500;  // umbral de gasto acumulado para VIP
const RFM_RISK_DAYS = 60;      // días sin comprar para considerar "en riesgo"

exports.computeSegmentsSecure = functions.https.onCall(async (data, context) => {
  requireAuth(context);
  if (!(await callerIsAdmin(context))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede segmentar clientes.");
  }

  try {
    // 1) Agregar pedidos pagados por comprador.
    const ordersSnap = await db.collection("orders").where("status", "==", "paid").get();
    const byBuyer = new Map(); // buyerUid -> { frequency, monetary, lastMs }

    ordersSnap.forEach((doc) => {
      const o = doc.data();
      const buyerUid = o.buyerUid;
      if (!buyerUid) return;

      const total = Number(o.totals && o.totals.total) || 0;

      // createdAt puede ser Timestamp (Firestore), Date o ISO string.
      let createdMs = 0;
      const c = o.createdAt;
      if (c) {
        if (typeof c.toMillis === "function") createdMs = c.toMillis();
        else if (c instanceof Date) createdMs = c.getTime();
        else if (typeof c === "string") createdMs = Date.parse(c) || 0;
        else if (typeof c.seconds === "number") createdMs = c.seconds * 1000;
      }

      const agg = byBuyer.get(buyerUid) || { frequency: 0, monetary: 0, lastMs: 0 };
      agg.frequency += 1;
      agg.monetary += total;
      if (createdMs > agg.lastMs) agg.lastMs = createdMs;
      byBuyer.set(buyerUid, agg);
    });

    // 2) Recorrer TODOS los usuarios del portal (los sin pedidos = 'nuevo').
    const usersSnap = await db.collection(PORTAL_USERS_COLLECTION).get();
    const counts = { vip: 0, activo: 0, en_riesgo: 0, nuevo: 0 };
    const now = Date.now();
    let processed = 0;

    // Batch para escribir el segment de cada usuario.
    let batch = db.batch();
    let pending = 0;
    const commitIfNeeded = async (force) => {
      if (pending >= 400 || (force && pending > 0)) {
        await batch.commit();
        batch = db.batch();
        pending = 0;
      }
    };

    for (const userDoc of usersSnap.docs) {
      const uid = userDoc.id;
      const agg = byBuyer.get(uid);

      let segment;
      if (!agg || agg.frequency === 0) {
        segment = "nuevo";
      } else {
        const recencyDays = agg.lastMs > 0
          ? Math.floor((now - agg.lastMs) / (24 * 60 * 60 * 1000))
          : Infinity;
        if (agg.monetary >= RFM_VIP_MONETARY || agg.frequency >= 3) {
          segment = "vip";
        } else if (recencyDays > RFM_RISK_DAYS) {
          segment = "en_riesgo";
        } else {
          segment = "activo";
        }
      }

      counts[segment] = (counts[segment] || 0) + 1;
      processed += 1;

      batch.set(userDoc.ref, {
        segment,
        segmentUpdatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      pending += 1;
      await commitIfNeeded(false);
    }

    await commitIfNeeded(true);

    return { processed, counts };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("computeSegmentsSecure error:", e);
    throw new functions.https.HttpsError("internal", "Error al segmentar clientes.");
  }
});

exports.notificationEngine = require('./notificationsEngine').notificationEngine;
exports.sendManualPromoNotification = require('./notificationsEngine').sendManualPromoNotification;
exports.datesReminderEngine = require('./notificationsEngine').datesReminderEngine;
exports.probarAvisoFechas = require('./notificationsEngine').probarAvisoFechas;
exports.markNotificationOpenedSecure = require('./notificationsEngine').markNotificationOpenedSecure;
exports.notifyOrderMilestoneErp = require('./notificationsEngine').notifyOrderMilestoneErp;
exports.notifyOrderMilestoneErpAlta = require('./notificationsEngine').notifyOrderMilestoneErpAlta;
exports.notifyOrderMilestoneWala = require('./notificationsEngine').notifyOrderMilestoneWala;
exports.cancelPromoCampaign = require('./notificationsEngine').cancelPromoCampaign;
exports.surveyReminderEngine = require('./notificationsEngine').surveyReminderEngine;
exports.probarAvisoAutomatico = require('./notificationsEngine').probarAvisoAutomatico;
exports.estadoEncuestaEntrega = require('./encuestaEntrega').estadoEncuestaEntrega;
exports.responderEncuestaEntrega = require('./encuestaEntrega').responderEncuestaEntrega;
exports.resultadosEncuestaEntrega = require('./encuestaEntrega').resultadosEncuestaEntrega;

// ── Pre-agregación analítica diaria (Fase 2, PARTE 1) ─────────────────────────
// Cron gen2 (00:20 hora Lima) que agrega el día anterior de analytics_events +
// analytics_sessions en analytics_daily/{YYYY-MM-DD}, más un callable de backfill
// solo-admin. La lógica vive en ./analyticsDaily (+ ./analyticsAggregations puras).
exports.aggregateAnalyticsDaily = require('./analyticsDaily').aggregateAnalyticsDaily;
exports.aggregateAnalyticsDailyBackfill = require('./analyticsDaily').aggregateAnalyticsDailyBackfill;
exports.aggregateAnalyticsToday = require('./analyticsDaily').aggregateAnalyticsToday;

// La papelera de productos: cada madrugada borra lo que lleva 30 días ahí (./papelera).
exports.vaciarPapeleraVieja = require('./papelera').vaciarPapeleraVieja;

// ── Búsqueda de clientes (Resultados › Clientes) ──────────────────────────────
// Guarda en cada perfil los comienzos de nombre/correo/DNI/teléfono para buscar
// entre todos los clientes. Ver ./clientesBusqueda.js.
exports.indexarBusquedaCliente = require('./clientesBusqueda').indexarBusquedaCliente;
exports.reindexarBusquedaClientes = require('./clientesBusqueda').reindexarBusquedaClientes;

// ── Diseños de la comunidad ───────────────────────────────────────────────────
// Los admins publican creaciones suyas; cualquiera las ve (sin sesión) y las
// usa de plantilla en el estudio. Ver ./comunidad.js y ./comunidadLogic.js.
exports.publicarEnComunidad = require('./comunidad').publicarEnComunidad;
exports.retirarDeComunidad = require('./comunidad').retirarDeComunidad;
exports.listarComunidad = require('./comunidad').listarComunidad;
exports.obtenerDisenoComunidad = require('./comunidad').obtenerDisenoComunidad;
exports.registrarUsoComunidad = require('./comunidad').registrarUsoComunidad;

// ════════════════════════════════════════════════════════════════════════════
// PAGOS USD / TIPO DE CAMBIO Y WEBHOOK DE CULQI (Fase 0 — economía)
// Aditivo: no altera el flujo de éxito existente de Culqi/PayPal. Solo añade
//   (1) culqiWebhook: confirma pagos server-side de forma IDEMPOTENTE.
//   (2) updateFxRate: cron diario que escribe config/fx leído por el frontend.
// Reglas de dinero: el total en PEN NO se toca; el USD se deriva del total PEN.
// ════════════════════════════════════════════════════════════════════════════

// ── culqiWebhook (onRequest) ──────────────────────────────────────────────────
// Culqi avisa aquí de cada cargo (URL configurada en su panel). Es la red de
// seguridad del cobro: si processCulqiPayment cobró pero se cortó antes de crear
// el pedido, el webhook lo crea.
//
// NO se cree lo que trae el aviso: cualquiera puede llamar a esta URL. Del aviso
// solo se toma el id del cargo y se le pide el cargo a la API de Culqi con la
// llave secreta. El monto, el estado y la metadata (que puso processCulqiPayment)
// salen de esa respuesta. Un aviso inventado no encuentra cargo y se ignora.
//
// Todo lo que hace es idempotente por id de cargo: el cobro y el webhook pueden
// llegar los dos, y Culqi reintenta.
//
// FIRMA (adicional): con CULQI_VERIFY_SIGNATURE='true' y CULQI_WEBHOOK_SECRET se
// exige además la firma del panel de Culqi.
exports.culqiWebhook = functions
  .runWith({ secrets: ["CULQI_SECRET_KEY"] })
  .https.onRequest(async (req, res) => {
  try {
    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }

    if (process.env.CULQI_VERIFY_SIGNATURE === "true") {
      const webhookSecret = process.env.CULQI_WEBHOOK_SECRET;
      if (!webhookSecret) {
        console.error("culqiWebhook: CULQI_VERIFY_SIGNATURE='true' pero falta CULQI_WEBHOOK_SECRET; se rechaza.");
        return res.status(401).send("signature verification not configured");
      }
      const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
      const providedSig = req.get("x-culqi-signature") || req.get("culqi-signature") ||
        req.get("x-signature") || req.get("signature") || "";
      if (!verifyWebhookSignature(rawBody, providedSig, webhookSecret)) {
        console.warn("culqiWebhook: firma inválida o ausente; se rechaza (401).");
        return res.status(401).send("invalid signature");
      }
    }

    const body = (typeof req.body === "object" && req.body) ? req.body : {};
    const chargeId = pagos.chargeIdDeEvento(body);
    if (!chargeId) return res.status(200).send("ignored");

    const secretKey = process.env.CULQI_SECRET_KEY;
    if (!secretKey) {
      console.error("culqiWebhook: CULQI_SECRET_KEY no configurada; no se puede verificar el cargo.");
      return res.status(500).send("not configured"); // Culqi reintenta
    }
    const resp = await fetch(`${CULQI_API}/charges/${encodeURIComponent(chargeId)}`, {
      headers: { "Authorization": `Bearer ${secretKey}` },
    });
    if (!resp.ok) {
      const detalle = await resp.text().catch(() => "");
      if (pagos.cargoNoExiste(resp.status, detalle)) {
        console.warn(`culqiWebhook: el cargo ${chargeId} no existe en Culqi; aviso ignorado.`);
        return res.status(200).send("unknown charge");
      }
      console.error("culqiWebhook: no se pudo consultar el cargo", chargeId, resp.status, detalle.slice(0, 300));
      return res.status(500).send("lookup failed"); // Culqi reintenta
    }
    const charge = await resp.json();
    if (!pagos.ventaExitosa(charge)) return res.status(200).send("not paid");

    const meta = charge.metadata || {};
    const montoCentimos = Number(charge.amount) || 0;
    const moneda = String(charge.currency_code || charge.currency || "").toUpperCase();
    await db.collection("culqiWebhookEvents").doc(chargeId).set({
      chargeId, tipo: meta.tipo || null, amount: montoCentimos, currency: moneda,
      receivedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    const pago = { metodo: "culqi", id: chargeId, montoPen: montoCentimos / 100, moneda, medio: constancia.medioDeCargoCulqi(charge) };
    const payment = { culqiChargeId: chargeId, montoPagado: montoCentimos };
    const anomalia = (motivo, extra = {}) => registrarAnomaliaPago(`culqi_${chargeId}`, {
      motivo, metodo: "culqi", chargeId, montoCentimos, moneda, metadata: meta, origen: "webhook", ...extra,
    });

    if (meta.tipo === "checkout" && meta.checkoutIntentId) {
      const checkout = await readCheckoutIntent(meta.checkoutIntentId, null).catch(() => null);
      const esperado = checkout ? pagos.aCentimos(pagos.cobroDeIntencion(checkout.intent) || 0) : 0;
      if (!checkout || moneda !== "PEN" || !pagos.coincideMonto(montoCentimos, esperado)) {
        await anomalia("webhook_no_cuadra", { esperadoCentimos: esperado });
        return res.status(200).send("mismatch");
      }
      await createPaidWebOrderFromIntent({ intentId: checkout.id, context: null, pago, payment });
    } else if (meta.tipo === "saldo" && meta.pedidoId && ["pedidos", "pedidos_web"].includes(meta.coleccion)) {
      await registrarPagoSaldo({ coleccion: meta.coleccion, pedidoId: meta.pedidoId, pago, payment });
      await marcarWalaPedidoPagado({ pedidoId: meta.pedidoId, metodoPago: "culqi", montoPagado: montoCentimos });
    } else if (meta.tipo === "enlace" && meta.enlaceId) {
      await marcarEnlacePagado({ enlaceId: String(meta.enlaceId), pago, payment: { culqiChargeId: chargeId } });
    } else if (meta.tipo === "sorteo") {
      await confirmarTicketSorteoDesdePago({ metadata: meta, pagoId: chargeId, metodoPago: "culqi" });
    } else {
      // Cargo de antes de este cambio o hecho fuera de la tienda: no se marca
      // nada como pagado sin saber qué es; queda para revisarlo a mano.
      await anomalia("webhook_sin_objetivo");
    }
    return res.status(200).send("ok");
  } catch (e) {
    console.error("culqiWebhook error:", e);
    // 500: Culqi reintenta; todo lo de arriba es idempotente.
    return res.status(500).send("error");
  }
});

// ── updateFxRate (cron diario) ────────────────────────────────────────────────
// Lee una API FX gratuita SIN key y escribe config/fx, que el frontend LEE para
// convertir el total PEN a USD (PayPal/Culqi-USD) y para el display de moneda local.
//
// Schema escrito en config/fx:
//   {
//     penPerUsd: number,            // soles por 1 USD (rates.PEN)
//     margin: number,              // margen de cobro (se CONSERVA el actual; 0.04 por defecto)
//     localPerUsd: { [code]: num },// todas las tasas vs USD (incluye COP, ARS, etc. para display)
//     updatedAt: serverTimestamp,
//     source, base, fetchedRateDate// metadatos de trazabilidad
//   }
// Fórmula de cobro USD (en el frontend): (penTotal / penPerUsd) * (1 + margin).
//
// Tolerancia a fallos: si el fetch falla, NO se sobrescribe config/fx (se conserva el
// último valor bueno) y se registra el error; el frontend usa su fallback.
exports.updateFxRate = onSchedule(
  {
    schedule: "0 6 * * *",       // diario 06:00
    timeZone: "America/Lima",     // hora de Lima
    retryCount: 2,
  },
  async (event) => {
    const FX_DEFAULT_MARGIN = 0.04; // 4% por defecto si aún no existe config/fx
    const fxRef = db.collection("config").doc("fx");

    try {
      // API FX gratuita sin key. Base USD.
      const resp = await fetch("https://open.er-api.com/v6/latest/USD");
      if (!resp.ok) {
        console.error("updateFxRate: fetch FX falló con status", resp.status);
        return; // se conserva el valor previo de config/fx
      }
      const json = await resp.json();
      const rates = json && json.rates;
      const penPerUsd = rates && Number(rates.PEN);

      if (!rates || !Number.isFinite(penPerUsd) || penPerUsd <= 0) {
        console.error("updateFxRate: respuesta FX sin PEN válido; no se sobrescribe config/fx.");
        return;
      }

      // Conservar el margin actual si ya existe; si no, usar el por defecto.
      let margin = FX_DEFAULT_MARGIN;
      try {
        const prev = await fxRef.get();
        if (prev.exists && Number.isFinite(Number(prev.data().margin))) {
          margin = Number(prev.data().margin);
        }
      } catch (e) {
        console.warn("updateFxRate: no se pudo leer margin previo, se usa el por defecto:", e.message);
      }

      await fxRef.set(
        {
          penPerUsd,                 // soles por 1 USD
          margin,                    // margen de cobro (configurable; se conserva)
          localPerUsd: rates,        // todas las tasas vs USD (display de moneda local)
          source: "open.er-api.com",
          base: json.base_code || "USD",
          fetchedRateDate: json.time_last_update_utc || null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true } // merge: no pisa otros campos que el admin pudiera añadir
      );

      console.log(`updateFxRate: config/fx actualizado. penPerUsd=${penPerUsd}, margin=${margin}`);
    } catch (e) {
      // Nunca se borra la última tasa buena: solo se registra el fallo.
      console.error("updateFxRate error (se conserva la tasa previa):", e);
    }
  }
);

// ════════════════════════════════════════════════════════════════════════════
// FEATURE B — "MIS FECHAS ESPECIALES" (registro de regalos por fecha)
// ────────────────────────────────────────────────────────────────────────────
// La página pública /regalar/:referralCode debe mostrar, SIN login, las fechas
// especiales del dueño + su wishlist, para que un tercero elija una fecha de
// entrega y compre un regalo. Enfoque SEGURO (decisión del usuario): el cliente
// NO lee Firestore directo; llama a esta Cloud Function, que devuelve SOLO datos
// mínimos y públicos. Así las reglas de portal_clientes_users quedan cerradas y
// nunca se expone email/teléfono/dni/perfil completo ni datos de terceros
// (otros recipients/familiares) más allá de su nombre como contexto del evento.
//
// onCall accesible SIN autenticación: cualquiera con el referralCode (KS-XXXXXX)
// puede consultarlo, igual que hoy se comparte la wishlist pública.
// ════════════════════════════════════════════════════════════════════════════

/**
 * Callable (público, sin login): getPublicGiftRegistry
 *
 * Entrada:  { referralCode: "KS-XXXXXX" }
 * Salida (éxito):
 *   {
 *     ok: true,
 *     ownerName: "Juan",                     // displayName/name del dueño (público)
 *     dates: [                               // giftRecipients[].events[] aplanado
 *       {
 *         type: "Cumpleaños"|"Aniversario"|"Fecha Especial",
 *         date: "YYYY-MM-DD",                // fecha de entrega seleccionable
 *         label: "Cumpleaños de mamá",       // customName || type (texto humano)
 *         recipientName: "Mamá",             // nombre del recipient (contexto)
 *         relation: "Padre/Madre"            // roleDisplay del recipient (contexto)
 *       }, ...
 *     ],
 *     wishlistItems: [                       // items de la wishlist del dueño
 *       { productId, productName, productImage, price, isGifted }, ...
 *     ]
 *   }
 * Salida (no encontrado / error tolerado): { ok: false }
 *
 * NO devuelve: email, teléfono, dni, ni el perfil completo del dueño ni de terceros.
 * Tolerante a errores: ante cualquier fallo o dato faltante responde { ok: false }
 * (o listas vacías) en vez de lanzar, para no romper la página pública.
 */
exports.getPublicGiftRegistry = functions.https.onCall(async (data, context) => {
  try {
    // ── Validar y normalizar el código ──────────────────────────────────────
    const referralCodeRaw = data && data.referralCode;
    const referralCode =
      typeof referralCodeRaw === "string" && referralCodeRaw.trim()
        ? referralCodeRaw.trim().toUpperCase()
        : null;
    if (!referralCode) {
      // No se lanza HttpsError: la página pública solo necesita { ok:false }.
      return { ok: false };
    }

    // ── Resolver el userId del dueño a partir del referralCode ──────────────
    // Estrategia 1 (preferida): la wishlist guarda userCode = referralCode y su
    // doc.id = userId; así obtenemos userId + items en una sola lectura.
    // Estrategia 2 (respaldo): query portal_clientes_users where referralCode==code,
    // por si el dueño aún no tiene wishlist creada pero sí fechas en su perfil.
    let userId = null;
    let wishlistItems = [];

    try {
      const wlSnap = await db
        .collection("wishlists")
        .where("userCode", "==", referralCode)
        .limit(1)
        .get();
      if (!wlSnap.empty) {
        const wlDoc = wlSnap.docs[0];
        const wlData = wlDoc.data() || {};
        userId = wlData.userId || wlDoc.id; // doc.id = uid del dueño
        const items = Array.isArray(wlData.items) ? wlData.items : [];
        // Campos públicos del item + isGifted (solo DISPONIBILIDAD; NO es PII) para que la
        // página marque "ya regalado" y evite que dos personas regalen lo mismo. NO se expone
        // giftedBy/addedAt ni ningún dato personal.
        wishlistItems = items.map((it) => ({
          productId: it.productId || null,
          productName: it.productName || "",
          productImage: it.productImage || "",
          // Precio snapshot guardado al agregar a la wishlist (items antiguos sin
          // el campo → null; el cliente ya lee item.price || 0). NO es PII.
          price: it.price ?? null,
          isGifted: !!it.isGifted,
        }));
      }
    } catch (e) {
      console.warn("getPublicGiftRegistry: fallo al leer wishlist por código:", e.message);
    }

    // Respaldo: si la wishlist no resolvió el userId, buscar en el perfil.
    if (!userId) {
      try {
        const userQ = await db
          .collection(PORTAL_USERS_COLLECTION)
          .where("referralCode", "==", referralCode)
          .limit(1)
          .get();
        if (!userQ.empty) {
          userId = userQ.docs[0].id;
        }
      } catch (e) {
        console.warn("getPublicGiftRegistry: fallo al resolver userId por referralCode:", e.message);
      }
    }

    // Sin dueño identificable → no existe el registro.
    if (!userId) {
      return { ok: false };
    }

    // ── Respaldo CONFIABLE de la wishlist: leer por doc.id = userId ──────────
    // Si la estrategia 1 (query por userCode) no trajo items (userCode con casing
    // distinto / ausente / lista creada de otra forma) pero SÍ resolvimos el userId,
    // leemos la wishlist directo por su id (= userId). Así los productos cargan
    // aunque el userCode no coincida. (Bug: cargaban las fechas pero no los items.)
    if (wishlistItems.length === 0 && userId) {
      try {
        const wlByIdSnap = await db.collection("wishlists").doc(String(userId)).get();
        if (wlByIdSnap.exists) {
          const items = Array.isArray(wlByIdSnap.data().items) ? wlByIdSnap.data().items : [];
          wishlistItems = items.map((it) => ({
            productId: it.productId || null,
            productName: it.productName || "",
            productImage: it.productImage || "",
            // Precio snapshot (mismo criterio que la estrategia 1; antiguos → null).
            price: it.price ?? null,
            isGifted: !!it.isGifted,
          }));
        }
      } catch (e) {
        console.warn("getPublicGiftRegistry: fallo al leer wishlist por userId:", e.message);
      }
    }

    // ── Leer el doc del dueño y extraer SOLO lo público ─────────────────────
    let ownerName = "Alguien";
    let dates = [];
    try {
      const ownerSnap = await db.collection(PORTAL_USERS_COLLECTION).doc(userId).get();
      if (ownerSnap.exists) {
        const owner = ownerSnap.data() || {};
        // Nombre público del dueño (mismo criterio que WishlistPublic).
        ownerName = owner.displayName || owner.name || "Alguien";

        // Aplanar giftRecipients[].events[] → dates[] (mínimo y público).
        const recipients = Array.isArray(owner.giftRecipients) ? owner.giftRecipients : [];
        recipients.forEach((recipient) => {
          if (!recipient || !Array.isArray(recipient.events)) return;
          const recipientName = recipient.name || "";
          // Relación con el dueño ("Padre/Madre", "Hijo/a"...); dato público,
          // mismo criterio que recipientName, para mostrar "(<relación>)".
          const recipientRelation = recipient.roleDisplay || "";
          // NUEVO — datos para replicar la tarjeta "bonita" de Fechas Importantes
          // en /regalar: foto de la persona + claves para derivar las ocasiones
          // globales (Día de la Mujer, San Valentín, ...) con getGlobalDates en el
          // cliente. No es PII sensible (mismo criterio que recipientName/relation).
          const recipientPhoto = recipient.photoUrl || null; // foto circular (o null)
          const recipientRoleKey = recipient.roleKey || ""; // pareja/hijos/padres/...
          const recipientGender = recipient.gender || ""; // Masculino/Femenino/Otro
          recipient.events.forEach((event) => {
            if (!event || !event.date) return; // sin fecha no es seleccionable
            dates.push({
              type: event.type || "Fecha Especial",
              date: event.date, // 'YYYY-MM-DD'
              // label = texto humano para la card; customName si lo definió.
              label: event.customName || event.type || "Fecha Especial",
              recipientName, // contexto ("Cumpleaños de Mamá"); no es PII sensible
              relation: recipientRelation, // contexto ("(Padre/Madre)"); no es PII sensible
              recipientPhoto, // NUEVO — foto de la persona para la tarjeta de /regalar
              roleKey: recipientRoleKey, // NUEVO — para derivar ocasiones globales en cliente
              gender: recipientGender, // NUEVO — para derivar ocasiones globales en cliente
            });
          });
        });

        // ── Cumpleaños PROPIO del dueño (owner.birthDate) ──────────────────
        // /regalar es para que REGALEN al dueño, así que su propio cumpleaños
        // debe aparecer como fecha regalable (de PRIMERO), junto a los de
        // terceros, para que también le puedan auto-regalar en su día.
        if (typeof owner.birthDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(owner.birthDate)) {
          dates.unshift({
            type: "Cumpleaños",
            date: owner.birthDate,
            label: "Cumpleaños",
            recipientName: ownerName, // el propio dueño (el festejado)
            relation: "", // sin relación: queda "Cumpleaños de <dueño>"
            // Foto de perfil del dueño: el avatar real vive en
            // avatarConfig.avatarUrl (lo guarda PerfilPage/AvatarStudio); se dejan
            // photoURL/avatarUrl como respaldo por si algún perfil los usa. null si no hay.
            recipientPhoto:
              (owner.avatarConfig && owner.avatarConfig.avatarUrl) ||
              owner.photoURL ||
              owner.avatarUrl ||
              null,
            roleKey: "", // el dueño no tiene rol de tercero
            gender: owner.gender || "", // por si deriva "Día de la Mujer/Hombre"
          });
        }
      } else {
        // El código resolvió a un userId que ya no tiene perfil → no existe.
        return { ok: false };
      }
    } catch (e) {
      console.warn("getPublicGiftRegistry: fallo al leer el perfil del dueño:", e.message);
      // El dueño existe (hay wishlist) pero no se pudieron leer las fechas;
      // se devuelve lo que se tenga (wishlist) con dates vacío, sin romper la página.
    }

    return {
      ok: true,
      ownerName,
      dates,
      wishlistItems,
    };
  } catch (err) {
    // Tolerante a errores: nunca lanza hacia la página pública.
    console.error("getPublicGiftRegistry error:", err);
    return { ok: false };
  }
});

/**
 * Marca un item de una wishlist AJENA como regalado + notifica al dueño.
 *
 * POR QUÉ ES UNA CLOUD FUNCTION (no un write directo del cliente, que es lo que
 * había antes en services/wishlist.js): quien compra el regalo casi nunca es el
 * dueño de esa wishlist —`wishlists/{userId}` exige ser el dueño para escribir
 * (firestore.rules) y `users/{userId}/notifications` exige ser admin para
 * crear—, así que un `updateDoc`/`addDoc` directo desde el navegador SIEMPRE se
 * rechazaba por permisos (en silencio: el try/catch del checkout solo hacía
 * console.warn y dejaba pasar la compra). El Admin SDK del servidor sí puede
 * escribir en nombre del dueño, así que la operación completa vive aquí.
 *
 * Tolerante a errores: nunca lanza (HttpsError incluido) para no bloquear la
 * confirmación de un pedido real por esto — responde { ok:false, error } y el
 * llamador (CheckoutPage.jsx) sigue igual, sin verificar el resultado.
 */
exports.markWishlistItemGiftedSecure = functions.https.onCall(async (data) => {
  try {
    const userCode = typeof data?.wishlistUserCode === "string" ? data.wishlistUserCode.trim().toUpperCase() : "";
    const productId = typeof data?.productId === "string" ? data.productId.trim() : "";
    const buyerName = typeof data?.buyerName === "string" && data.buyerName.trim() ? data.buyerName.trim() : "Alguien";
    if (!userCode || !productId) return { ok: false, error: "Datos incompletos" };

    const snap = await db.collection("wishlists").where("userCode", "==", userCode).limit(1).get();
    if (snap.empty) return { ok: false, error: "Lista no encontrada" };

    const wishlistDoc = snap.docs[0];
    const items = Array.isArray(wishlistDoc.data().items) ? wishlistDoc.data().items : [];
    const idx = items.findIndex((it) => it && it.productId === productId);
    if (idx === -1) return { ok: false, error: "Producto no encontrado en la lista" };

    items[idx] = { ...items[idx], isGifted: true, giftedBy: buyerName };
    await wishlistDoc.ref.update({ items });

    // Notificar al dueño: best-effort, NO revierte el marcado de arriba si falla.
    const ownerId = wishlistDoc.data().userId || wishlistDoc.id;
    try {
      await db.collection("users").doc(ownerId).collection("notifications").add({
        title: "¡Alguien acaba de regalarte algo de tu lista! 🎁",
        body: "Han comprado un regalo de tu lista de deseos. ¡Qué emoción!",
        createdAt: new Date().toISOString(),
        read: false,
        type: "wishlist_gift",
      });
    } catch (e) {
      console.warn("markWishlistItemGiftedSecure: no se pudo notificar al dueño:", e.message);
    }

    return { ok: true };
  } catch (err) {
    console.error("markWishlistItemGiftedSecure error:", err);
    return { ok: false, error: err.message };
  }
});

/**
 * Notifica al dueño de una wishlist que alguien la visitó (link público
 * /wishlist/:userCode). Mismo motivo que markWishlistItemGiftedSecure: crear en
 * users/{uid}/notifications exige ser admin, así que un visitante anónimo nunca
 * puede hacerlo desde el cliente. Tolerante a errores: nunca lanza.
 */
exports.notifyWishlistVisitSecure = functions.https.onCall(async (data) => {
  try {
    const userId = typeof data?.userId === "string" ? data.userId.trim() : "";
    if (!userId) return { ok: false };
    await db.collection("users").doc(userId).collection("notifications").add({
      title: "¡Alguien visitó tu lista de deseos! 👀",
      body: "Un amigo o familiar acaba de ver tu lista de regalos.",
      createdAt: new Date().toISOString(),
      read: false,
      type: "wishlist_visit",
    });
    return { ok: true };
  } catch (err) {
    console.warn("notifyWishlistVisitSecure error:", err.message);
    return { ok: false };
  }
});

// ════════════════════════════════════════════════════════════════════════════
// S-1 — PAGOS PAYPAL SERVER-SIDE (CABLEADO AL CLIENTE TRAS EL FLAG, OFF POR DEFECTO)
// ────────────────────────────────────────────────────────────────────────────
// Estas dos Cloud Functions mueven el cobro de PayPal al servidor para cerrar el
// agujero S-1 (con el flujo viejo el cliente captura el pago en el navegador y
// escribe directo a pedidos_web). PaypalCheckout.jsx YA las invoca
// (createPaypalOrderSecure / capturePaypalOrderSecure) cuando el build flag
// VITE_PAYPAL_SERVER_SIDE === 'true'. Por defecto el flag está APAGADO, así que el
// cliente sigue usando el flujo viejo y la sola existencia de estas CFs NO rompe
// nada.
//
// Pasos para ACTIVAR el flujo server-side (los hace el DUEÑO):
//   1) configurar PAYPAL_CLIENT_ID y PAYPAL_SECRET en las Cloud Functions,
//   2) para producción, poner PAYPAL_ENV='live' (sin esto se usa sandbox),
//   3) probar primero en sandbox,
//   4) recién entonces poner VITE_PAYPAL_SERVER_SIDE=true en Vercel y redeployar
//      el frontend.
//
// Flujo previsto (igual de robusto que processCulqiPayment/H-11):
//   1) createPaypalOrderSecure({ pedidoId }):
//        - autentica al usuario,
//        - RECALCULA el monto USD server-side desde el pedido real (PEN -> USD con
//          config/fx), NUNCA confía en un monto del cliente,
//        - crea la orden en PayPal (intent CAPTURE) con OAuth,
//        - devuelve { orderID } para que el cliente abra el aprobador de PayPal.
//   2) capturePaypalOrderSecure({ orderID, pedidoId }):
//        - autentica,
//        - captura la orden en PayPal,
//        - verifica status === 'COMPLETED' y que el monto capturado coincide con el
//          recalculado server-side,
//        - SOLO entonces marca el pedido como pagado en pedidos_web vía Admin SDK,
//          de forma idempotente por captureId.
//
// Si faltan envs (PAYPAL_CLIENT_ID/PAYPAL_SECRET), ambas responden un error CLARO
// (failed-precondition). Con VITE_PAYPAL_SERVER_SIDE apagado (por defecto) ningún
// cliente las llama, así que esto no afecta a producción hasta que el dueño active
// el flag.

// Base de la API REST de PayPal según el modo (sandbox por defecto = seguro para probar).
// Para producción, el dueño debe poner PAYPAL_ENV='live'.
function paypalApiBase() {
  return process.env.PAYPAL_ENV === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

// Obtiene un access token OAuth2 (client_credentials) de PayPal. Lanza HttpsError
// con mensaje claro si faltan credenciales o si PayPal rechaza.
async function getPaypalAccessToken() {
  const clientId = process.env.PAYPAL_CLIENT_ID;
  const secret = process.env.PAYPAL_SECRET;
  if (!clientId || !secret) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "PayPal no está configurado en el servidor (faltan PAYPAL_CLIENT_ID y/o PAYPAL_SECRET)."
    );
  }
  const basic = Buffer.from(`${clientId}:${secret}`).toString("base64");
  const resp = await fetch(`${paypalApiBase()}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      "Authorization": `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.access_token) {
    console.error("getPaypalAccessToken: PayPal OAuth falló:", resp.status, json);
    throw new functions.https.HttpsError("internal", "No se pudo autenticar con PayPal.");
  }
  return json.access_token;
}

// Recalcula el monto USD AUTORITATIVO del pedido server-side: lee el total en PEN
// del pedido real (pedidos_web/pedidos en el ERP) y lo convierte a USD con config/fx
// usando la misma fórmula del frontend: (penTotal / penPerUsd) * (1 + margin).
// Devuelve { usd: "12.34", penTotal, penPerUsd, margin } o lanza HttpsError claro.
async function computePaypalUsdForOrder(pedidoId, context) {
  const oid = pedidoId != null ? String(pedidoId) : null;
  if (!oid) {
    throw new functions.https.HttpsError("invalid-argument", "Se requiere pedidoId.");
  }

  // 1) Lo que se cobra en PEN: el de la intención (checkout/landing) o el saldo
  // de un pedido validado (mismas reglas que Culqi: objetivoSaldoPedido).
  let checkout = null;
  try {
    checkout = await readCheckoutIntent(oid, context, { exigirVigente: true });
  } catch (e) {
    if (!(e instanceof functions.https.HttpsError) || e.code !== "not-found") throw e;
  }
  let penTotal;
  let saldo = null;
  if (checkout) {
    penTotal = pagos.cobroDeIntencion(checkout.intent);
  } else {
    saldo = await objetivoSaldoPedido(oid);
    penTotal = saldo.montoCentimos / 100;
  }
  if (!Number.isFinite(penTotal) || penTotal <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "El pedido no tiene un monto válido por cobrar.");
  }

  // 2) Tasa FX desde config/fx (la misma que usa el frontend).
  const fxSnap = await db.collection("config").doc("fx").get();
  if (!fxSnap.exists) {
    throw new functions.https.HttpsError("failed-precondition", "Tipo de cambio no disponible (config/fx).");
  }
  const fx = fxSnap.data() || {};
  const penPerUsd = Number(fx.penPerUsd);
  const margin = Number.isFinite(Number(fx.margin)) ? Number(fx.margin) : 0;
  if (!Number.isFinite(penPerUsd) || penPerUsd <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "Tipo de cambio inválido (penPerUsd).");
  }

  // 3) USD final con margen, redondeado a 2 decimales (formato PayPal).
  const usdNum = (penTotal / penPerUsd) * (1 + margin);
  const usd = usdNum.toFixed(2);
  if (!(Number(usd) > 0)) {
    throw new functions.https.HttpsError("failed-precondition", "Monto USD calculado inválido.");
  }
  return { usd, penTotal, penPerUsd, margin, checkout, saldo };
}

// Orden de PayPal creada por createPaypalOrderSecure: el monto USD con el que
// se creó (el tipo de cambio puede cambiar antes de capturar) y de qué pedido es.
const PAYPAL_ORDENES_COLLECTION = "paypal_ordenes";

// ── createPaypalOrderSecure({ pedidoId }) ──────────────────────────────────────
// Crea la orden PayPal (intent CAPTURE) con el monto USD recalculado server-side.
// Devuelve { orderID, amountUsd, pedidoId } para que el cliente abra el aprobador.
exports.createPaypalOrderSecure = functions.https.onCall(async (data, context) => {
  if (esPrecalentamiento(data)) return precalentar();
  requireAuth(context);
  const pedidoId = data && (data.pedidoId || data.orderId);

  // Monto USD autoritativo (recalculado del pedido real; nunca del cliente).
  const { usd, penTotal } = await computePaypalUsdForOrder(pedidoId, context);

  const accessToken = await getPaypalAccessToken();
  const resp = await fetch(`${paypalApiBase()}/v2/checkout/orders`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [
        {
          // reference_id liga la orden de PayPal con el pedido para validar al capturar.
          reference_id: String(pedidoId),
          description: `Pago del pedido #${pedidoId}`,
          custom_id: String(pedidoId),
          amount: {
            currency_code: "USD",
            value: usd,
          },
        },
      ],
    }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.id) {
    console.error("createPaypalOrderSecure: PayPal rechazó la creación:", resp.status, json);
    throw new functions.https.HttpsError("internal", "PayPal no pudo crear la orden.");
  }
  await db.collection(PAYPAL_ORDENES_COLLECTION).doc(String(json.id)).set({
    pedidoId: String(pedidoId), uid: context.auth.uid, usd, penTotal,
    createdAt: FieldValue.serverTimestamp(),
  });

  return { orderID: json.id, amountUsd: usd, pedidoId: String(pedidoId) };
});

// ── capturePaypalOrderSecure({ orderID, pedidoId }) ────────────────────────────
// Captura la orden en PayPal, verifica COMPLETED + monto recalculado, y SOLO
// entonces marca el pedido como pagado en pedidos_web vía Admin SDK (idempotente
// por captureId). Espejo de la lógica de processCulqiPayment/culqiWebhook.
exports.capturePaypalOrderSecure = functions.https.onCall(async (data, context) => {
  if (esPrecalentamiento(data)) return precalentar();
  const uid = requireAuth(context);
  const orderID = data && data.orderID ? String(data.orderID) : "";
  const pedidoId = data && (data.pedidoId || data.orderId) ? String(data.pedidoId || data.orderId) : "";
  if (!orderID || !pedidoId) {
    throw new functions.https.HttpsError("invalid-argument", "Se requieren orderID de PayPal y pedidoId.");
  }

  // La orden la creó createPaypalOrderSecure para ESTE pedido y usuario, con un
  // monto USD fijo: se compara contra ese monto (el tipo de cambio pudo cambiar
  // mientras la persona aprobaba en PayPal). Órdenes anteriores a este registro:
  // se recalcula como antes.
  const ordenSnap = await db.collection(PAYPAL_ORDENES_COLLECTION).doc(orderID).get();
  const orden = ordenSnap.exists ? ordenSnap.data() : null;
  if (orden && (orden.pedidoId !== pedidoId || orden.uid !== uid)) {
    throw new functions.https.HttpsError("permission-denied", "La orden de PayPal no corresponde a este pedido.");
  }
  const calculo = await computePaypalUsdForOrder(pedidoId, context);
  const expectedUsd = orden ? orden.usd : calculo.usd;
  const checkout = calculo.checkout;
  const saldo = calculo.saldo;

  // Un cobro a la vez sobre el mismo pedido (ver reservarCobroIntencion).
  let cerrojo = null;
  if (checkout) {
    await reservarCobroIntencion(checkout.ref, uid, "paypal");
  } else {
    cerrojo = await reservarCobroGenerico(saldo.clave, uid, "paypal");
  }
  const liberar = () => (checkout ? liberarCobroIntencion(checkout.ref) : liberarCobroGenerico(cerrojo));

  let resp;
  let json;
  try {
    const accessToken = await getPaypalAccessToken();
    resp = await fetch(`${paypalApiBase()}/v2/checkout/orders/${encodeURIComponent(orderID)}/capture`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        // Reintentar la captura de la misma orden no cobra dos veces.
        "PayPal-Request-Id": `wala-capture-${orderID}`,
      },
      body: JSON.stringify({}),
    });
    json = await resp.json().catch(() => ({}));
  } catch (e) {
    // No se sabe si PayPal capturó: no se libera el pedido (ver Culqi).
    console.error("capturePaypalOrderSecure: respuesta de PayPal perdida:", e);
    await registrarAnomaliaPago(`paypal_${orderID}`, {
      motivo: "respuesta_perdida", metodo: "paypal", orderID, pedidoId, uid,
    });
    throw new functions.https.HttpsError("unavailable",
      "No pudimos confirmar tu pago. No vuelvas a pagar todavía: si se realizó, aparecerá en «Mis pedidos» en unos minutos.");
  }
  if (!resp.ok || json.status !== "COMPLETED") {
    console.error("capturePaypalOrderSecure: PayPal no completó la captura:", resp.status, json);
    await liberar();
    throw new functions.https.HttpsError("failed-precondition", "PayPal no pudo completar el pago.");
  }

  const pu = (json.purchase_units && json.purchase_units[0]) || {};
  const capture = (pu.payments && pu.payments.captures && pu.payments.captures[0]) || {};
  const capturedValue = capture.amount && capture.amount.value;
  const capturedCurrency = capture.amount && capture.amount.currency_code;
  const captureId = capture.id ? String(capture.id) : null;
  const refId = pu.reference_id || pu.custom_id || null;

  // El dinero YA se capturó: si algo no cuadra no se marca pagado, pero queda
  // registrado para devolverlo o completarlo a mano.
  const problema =
    capture.status !== "COMPLETED" ? `captura ${capture.status}` :
      capturedCurrency !== "USD" ? `moneda ${capturedCurrency}` :
        Math.abs(Number(capturedValue) - Number(expectedUsd)) > 0.01 ? `monto ${capturedValue} != ${expectedUsd}` :
          (refId && String(refId) !== pedidoId) ? `reference_id ${refId}` : null;
  if (problema) {
    console.error(`capturePaypalOrderSecure: ${problema} (pedido ${pedidoId}, orden ${orderID})`);
    await registrarAnomaliaPago(`paypal_${captureId || orderID}`, {
      motivo: "captura_no_cuadra", detalle: problema, metodo: "paypal", orderID, captureId, pedidoId, uid,
      capturedValue: capturedValue || null, expectedUsd,
    });
    await liberar();
    throw new functions.https.HttpsError("failed-precondition",
      "El pago no coincide con tu pedido. Lo revisaremos y te escribiremos.");
  }

  const pago = {
    metodo: "paypal", id: captureId || orderID, montoPen: calculo.penTotal,
    moneda: "USD", montoUsd: Number(capturedValue),
  };
  const payment = { paypalOrderId: orderID, paypalCaptureId: captureId, montoPagadoUsd: capturedValue };
  let createdPedidoWebId = null;
  try {
    if (checkout) {
      createdPedidoWebId = await createPaidWebOrderFromIntent({ intentId: checkout.id, context, pago, payment });
    } else {
      await registrarPagoSaldo({ coleccion: saldo.coleccion, pedidoId: saldo.pedidoId, pago, payment });
      await marcarWalaPedidoPagado({ pedidoId: saldo.pedidoId, metodoPago: "paypal", montoPagado: capturedValue });
    }
  } catch (e) {
    console.error("capturePaypalOrderSecure: el cobro se capturó pero no se pudo registrar:", e);
    await registrarAnomaliaPago(`paypal_${captureId || orderID}`, {
      motivo: "cobrado_sin_registrar", metodo: "paypal", orderID, captureId, pedidoId, uid,
      capturedValue, error: String(e.message || e),
    });
  }
  if (!checkout) await liberarCobroGenerico(cerrojo);

  return {
    success: true,
    status: "COMPLETED",
    captureId,
    amountUsd: capturedValue,
    pedidoId,
    pedidoWebId: createdPedidoWebId,
  };
});

// ── Adelanto internacional de TikTok Live (USD 20, server-authoritative) ──────
// Kenta crea/reutiliza el enlace por HTTP autenticado. El navegador público solo
// puede crear/capturar la orden asociada al linkId; monto y moneda nunca vienen
// del cliente. Los metadatos privados del chat viven fuera de enlaces_pago.
const KENTA_PAYMENT_META_COLLECTION = "payment_link_integrations";

function kentaPaymentToken() {
  const token = String(process.env.KENTA_PAYMENT_API_TOKEN || "").trim();
  if (!token) throw new Error("KENTA_PAYMENT_API_TOKEN no está configurado.");
  return token;
}

function allowedTikTokLine(line) {
  const configured = String(
    process.env.KENTA_TIKTOK_LINE_KEYS || "qr_0bd059072a,Live - Tik Tok"
  ).split(",").map((v) => v.trim()).filter(Boolean);
  return configured.includes(String(line || "").trim());
}

function publicPaymentUrl(linkId) {
  const site = String(process.env.PUBLIC_SITE_URL || "https://wala.pe").replace(/\/+$/, "");
  return `${site}/pago-rapido/${linkId}`;
}

async function notifyKentaPaymentCompleted(linkId, publicData, privateData) {
  const callbackUrl = String(process.env.KENTA_PAYMENT_CALLBACK_URL || "").trim();
  const callbackSecret = String(process.env.KENTA_PAYMENT_CALLBACK_SECRET || "").trim();
  if (!callbackUrl || !callbackSecret || !privateData) {
    throw new Error("El callback de pago a Kenta no está configurado completamente.");
  }

  const event = {
    event: "payment.completed",
    paymentLinkId: linkId,
    tenantId: privateData.tenantId,
    chatId: privateData.chatId,
    phone: privateData.phone,
    line: privateData.line,
    country: privateData.country,
    amount: Number(ADVANCE_AMOUNT_USD),
    currency: "USD",
    status: "paid",
    paypalOrderId: publicData.paypalOrderId || null,
    paypalCaptureId: publicData.paypalCaptureId || null,
  };
  const raw = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = callbackSignature(callbackSecret, timestamp, raw);
  const response = await fetch(callbackUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Wala-Timestamp": timestamp,
      "X-Wala-Signature": signature,
      "X-Wala-Event-Id": `payment.completed:${linkId}`,
    },
    body: raw,
  });
  if (!response.ok) throw new Error(`Kenta callback HTTP ${response.status}`);
  return { sent: true };
}

exports.createKentaInternationalAdvanceLink = functions.https.onRequest(async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed" });
  try {
    const token = kentaPaymentToken();
    const authHeader = String(req.get("authorization") || "");
    const supplied = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!safeEqual(token, supplied)) return res.status(401).json({ error: "unauthorized" });

    const payload = validateCreatePayload(req.body);
    if (!allowedTikTokLine(payload.line)) {
      return res.status(422).json({ error: "line_not_allowed" });
    }
    const idem = String(req.get("idempotency-key") || "").trim();
    if (!idem || idem.length > 240) return res.status(400).json({ error: "invalid_idempotency_key" });

    const linkId = paymentLinkId(token, idem);
    const linkRef = db.collection("enlaces_pago").doc(linkId);
    const metaRef = db.collection(KENTA_PAYMENT_META_COLLECTION).doc(linkId);
    const expiresAt = admin.firestore.Timestamp.fromMillis(Date.now() + ADVANCE_TTL_MS);
    let outcome = "created";

    await db.runTransaction(async (t) => {
      const snap = await t.get(linkRef);
      const current = snap.exists ? (snap.data() || {}) : null;
      if (current && current.estado === "pagado") {
        outcome = "paid";
        return;
      }
      if (current && current.estado === "pendiente" && !isExpired(current)) {
        outcome = "reused";
        return;
      }
      const base = {
        concepto: "Adelanto TikTok Live internacional",
        tipo: ADVANCE_TYPE,
        moneda: "USD",
        monto: Number(ADVANCE_AMOUNT_USD),
        montoUSD: Number(ADVANCE_AMOUNT_USD),
        estado: "pendiente",
        expiresAt,
        updatedAt: FieldValue.serverTimestamp(),
        generation: Number((current && current.generation) || 0) + 1,
        paypalOrderId: FieldValue.delete(),
        paypalCaptureId: FieldValue.delete(),
        pagadoEn: FieldValue.delete(),
      };
      if (!current) base.createdAt = FieldValue.serverTimestamp();
      t.set(linkRef, base, { merge: true });
      t.set(metaRef, {
        ...payload,
        type: ADVANCE_TYPE,
        idempotencyKeyHash: crypto.createHash("sha256").update(idem).digest("hex"),
        updatedAt: FieldValue.serverTimestamp(),
        ...(current ? {} : { createdAt: FieldValue.serverTimestamp() }),
      }, { merge: true });
    });

    const fresh = await linkRef.get();
    const data = fresh.data() || {};
    return res.status(outcome === "created" ? 201 : 200).json({
      id: linkId,
      url: publicPaymentUrl(linkId),
      amount: Number(ADVANCE_AMOUNT_USD),
      currency: "USD",
      status: data.estado || "pending",
      outcome,
      expiresAt: data.expiresAt && data.expiresAt.toDate
        ? data.expiresAt.toDate().toISOString()
        : null,
    });
  } catch (error) {
    console.error("createKentaInternationalAdvanceLink:", error);
    return res.status(422).json({ error: "invalid_request", message: error.message });
  }
});

exports.createPaypalInternationalAdvanceOrder = functions.https.onCall(async (data) => {
  const linkId = String(data && data.linkId || "").trim();
  if (!linkId) throw new functions.https.HttpsError("invalid-argument", "Se requiere linkId.");
  const ref = db.collection("enlaces_pago").doc(linkId);
  const snap = await ref.get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "Enlace no encontrado.");
  const link = snap.data() || {};
  if (link.tipo !== ADVANCE_TYPE || link.moneda !== "USD" || Number(link.monto) !== Number(ADVANCE_AMOUNT_USD)) {
    throw new functions.https.HttpsError("failed-precondition", "El enlace no corresponde al adelanto internacional.");
  }
  if (link.estado !== "pendiente" || isExpired(link)) {
    throw new functions.https.HttpsError("failed-precondition", "El enlace no está vigente.");
  }

  const accessToken = await getPaypalAccessToken();
  const response = await fetch(`${paypalApiBase()}/v2/checkout/orders`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": `wala-advance-create-${linkId}`,
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{
        reference_id: linkId,
        custom_id: linkId,
        description: "Adelanto TikTok Live internacional",
        amount: { currency_code: "USD", value: ADVANCE_AMOUNT_USD },
      }],
    }),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.id) {
    console.error("createPaypalInternationalAdvanceOrder:", response.status, json);
    throw new functions.https.HttpsError("internal", "No se pudo iniciar el pago seguro.");
  }
  await ref.set({ paypalOrderId: json.id, orderCreatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { orderID: json.id, amountUsd: ADVANCE_AMOUNT_USD, linkId };
});

exports.capturePaypalInternationalAdvanceOrder = functions.https.onCall(async (data) => {
  const linkId = String(data && data.linkId || "").trim();
  const orderID = String(data && data.orderID || "").trim();
  if (!linkId || !orderID) {
    throw new functions.https.HttpsError("invalid-argument", "Se requieren linkId y orderID.");
  }
  const ref = db.collection("enlaces_pago").doc(linkId);
  const initial = await ref.get();
  if (!initial.exists) throw new functions.https.HttpsError("not-found", "Enlace no encontrado.");
  const before = initial.data() || {};
  if (before.estado === "pagado") {
    const retryMetaRef = db.collection(KENTA_PAYMENT_META_COLLECTION).doc(linkId);
    const retryMetaSnap = await retryMetaRef.get();
    const retryMeta = retryMetaSnap.exists ? (retryMetaSnap.data() || {}) : null;
    if (retryMeta && retryMeta.callbackStatus !== "sent") {
      try {
        await notifyKentaPaymentCompleted(linkId, before, retryMeta);
        await retryMetaRef.set({ callbackStatus: "sent", callbackAt: FieldValue.serverTimestamp() }, { merge: true });
      } catch (error) {
        console.error("Reintento inmediato de callback a Kenta falló:", error);
      }
    }
    return { success: true, status: "COMPLETED", alreadyPaid: true, captureId: before.paypalCaptureId || null, amountUsd: ADVANCE_AMOUNT_USD };
  }
  if (before.tipo !== ADVANCE_TYPE || before.paypalOrderId !== orderID || isExpired(before)) {
    throw new functions.https.HttpsError("failed-precondition", "La orden no corresponde a un enlace vigente.");
  }

  const accessToken = await getPaypalAccessToken();
  const response = await fetch(`${paypalApiBase()}/v2/checkout/orders/${encodeURIComponent(orderID)}/capture`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": `wala-advance-capture-${linkId}`,
    },
    body: JSON.stringify({}),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.status !== "COMPLETED") {
    console.error("capturePaypalInternationalAdvanceOrder:", response.status, json);
    throw new functions.https.HttpsError("failed-precondition", "El pago no pudo confirmarse.");
  }
  const pu = (json.purchase_units || [])[0] || {};
  const capture = (((pu.payments || {}).captures || [])[0]) || {};
  const capturedAmount = capture.amount || {};
  if (capture.status !== "COMPLETED" || capturedAmount.currency_code !== "USD" || capturedAmount.value !== ADVANCE_AMOUNT_USD) {
    throw new functions.https.HttpsError("failed-precondition", "La captura no coincide con el adelanto esperado.");
  }
  if (String(pu.reference_id || pu.custom_id || "") !== linkId) {
    throw new functions.https.HttpsError("failed-precondition", "La captura pertenece a otro enlace.");
  }

  await db.runTransaction(async (t) => {
    const latestSnap = await t.get(ref);
    const latest = latestSnap.data() || {};
    if (latest.estado === "pagado") return;
    if (latest.estado !== "pendiente" || latest.paypalOrderId !== orderID) {
      throw new functions.https.HttpsError("aborted", "El enlace cambió mientras se confirmaba el pago.");
    }
    t.set(ref, {
      estado: "pagado",
      paypalOrderId: orderID,
      paypalCaptureId: capture.id || null,
      pagadoEn: new Date().toISOString(),
      pagadoAt: FieldValue.serverTimestamp(),
      metodoPago: "paypal",
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });

  const metaRef = db.collection(KENTA_PAYMENT_META_COLLECTION).doc(linkId);
  const metaSnap = await metaRef.get();
  const paidData = (await ref.get()).data() || {};
  try {
    await notifyKentaPaymentCompleted(linkId, paidData, metaSnap.exists ? metaSnap.data() : null);
    await metaRef.set({ callbackStatus: "sent", callbackAt: FieldValue.serverTimestamp() }, { merge: true });
  } catch (error) {
    console.error("Callback de pago a Kenta falló:", error);
    await metaRef.set({ callbackStatus: "failed", callbackError: String(error.message || error), callbackUpdatedAt: FieldValue.serverTimestamp() }, { merge: true });
  }
  return { success: true, status: "COMPLETED", captureId: capture.id || null, amountUsd: ADVANCE_AMOUNT_USD, linkId };
});

// ── Enlaces de pago en dólares (generador del admin) por el servidor ─────────
// Antes el navegador creaba la orden de PayPal con el monto que quisiera, la
// capturaba y marcaba el enlace como pagado él mismo. Con las reglas cerradas esa
// marca ya no la puede escribir el navegador; ahora monto, captura y marca los
// hace el servidor, como en el adelanto internacional de arriba.
function datosEnlaceUsd(link) {
  if (!link || link.tipo === ADVANCE_TYPE) {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace se paga por otro camino.");
  }
  if (link.estado === "pagado") {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace ya fue pagado.");
  }
  if (link.estado && link.estado !== "pendiente") {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace ya no está disponible.");
  }
  if (pagos.enlaceVencido(link)) {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace venció. Pide uno nuevo por el chat.");
  }
  if (String(link.moneda || "USD").toUpperCase() !== "USD") {
    throw new functions.https.HttpsError("failed-precondition", "Este enlace se paga con tarjeta en soles.");
  }
  const monto = Number(link.monto ?? link.montoUSD);
  if (!Number.isFinite(monto) || monto < 1) {
    throw new functions.https.HttpsError("failed-precondition", "El enlace no tiene un monto válido.");
  }
  return { usd: monto.toFixed(2) };
}

exports.createPaypalEnlaceOrderSecure = functions.https.onCall(async (data) => {
  const linkId = String(data && data.linkId || "").trim();
  if (!linkId) throw new functions.https.HttpsError("invalid-argument", "Se requiere linkId.");
  const ref = db.collection("enlaces_pago").doc(linkId);
  const snap = await ref.get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "Enlace no encontrado.");
  const link = snap.data() || {};
  const { usd } = datosEnlaceUsd(link);

  const accessToken = await getPaypalAccessToken();
  const response = await fetch(`${paypalApiBase()}/v2/checkout/orders`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{
        reference_id: linkId,
        custom_id: linkId,
        description: String(link.concepto || `Pago de enlace #${linkId}`).slice(0, 120),
        amount: { currency_code: "USD", value: usd },
      }],
    }),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.id) {
    console.error("createPaypalEnlaceOrderSecure:", response.status, json);
    throw new functions.https.HttpsError("internal", "No se pudo iniciar el pago seguro.");
  }
  await ref.set({ paypalOrderId: json.id, paypalOrderUsd: usd, orderCreatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { orderID: json.id, amountUsd: usd, linkId };
});

exports.capturePaypalEnlaceOrderSecure = functions.https.onCall(async (data) => {
  const linkId = String(data && data.linkId || "").trim();
  const orderID = String(data && data.orderID || "").trim();
  if (!linkId || !orderID) throw new functions.https.HttpsError("invalid-argument", "Se requieren linkId y orderID.");
  const ref = db.collection("enlaces_pago").doc(linkId);
  const snap = await ref.get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "Enlace no encontrado.");
  const link = snap.data() || {};
  if (link.estado === "pagado" && link.paypalOrderId === orderID) {
    return { success: true, status: "COMPLETED", alreadyPaid: true, captureId: link.paypalCaptureId || null };
  }
  if (link.paypalOrderId !== orderID) {
    throw new functions.https.HttpsError("failed-precondition", "La orden no corresponde a este enlace.");
  }
  const { usd } = datosEnlaceUsd(link);
  const esperado = link.paypalOrderUsd || usd;

  const accessToken = await getPaypalAccessToken();
  const response = await fetch(`${paypalApiBase()}/v2/checkout/orders/${encodeURIComponent(orderID)}/capture`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": `wala-enlace-capture-${orderID}`,
    },
    body: JSON.stringify({}),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.status !== "COMPLETED") {
    console.error("capturePaypalEnlaceOrderSecure:", response.status, json);
    throw new functions.https.HttpsError("failed-precondition", "El pago no pudo confirmarse.");
  }
  const pu = (json.purchase_units || [])[0] || {};
  const capture = (((pu.payments || {}).captures || [])[0]) || {};
  const amount = capture.amount || {};
  if (capture.status !== "COMPLETED" || amount.currency_code !== "USD" ||
    Math.abs(Number(amount.value) - Number(esperado)) > 0.01 ||
    String(pu.reference_id || pu.custom_id || "") !== linkId) {
    await registrarAnomaliaPago(`paypal_enlace_${capture.id || orderID}`, {
      motivo: "captura_no_cuadra", metodo: "paypal", linkId, orderID, captureId: capture.id || null,
      capturedValue: amount.value || null, esperado,
    });
    throw new functions.https.HttpsError("failed-precondition", "El pago no coincide con el enlace. Lo revisaremos.");
  }
  await db.runTransaction(async (t) => {
    const latest = await t.get(ref);
    if ((latest.data() || {}).estado === "pagado") return;
    t.set(ref, {
      estado: "pagado",
      paypalOrderId: orderID,
      paypalCaptureId: capture.id || null,
      pagadoEn: new Date().toISOString(),
      pagadoAt: FieldValue.serverTimestamp(),
      metodoPago: "paypal",
      montoPagado: Number(amount.value),
    }, { merge: true });
  });
  return { success: true, status: "COMPLETED", captureId: capture.id || null, amountUsd: amount.value, linkId };
});

// ── Página de regalo (/regalo/:orderId) ──────────────────────────────────────
// La abre quien RECIBE el regalo, sin cuenta. Antes leía el pedido entero desde
// el navegador (nombre, dirección, teléfono del comprador…); ahora el servidor
// devuelve solo los datos del regalo.
exports.obtenerRegaloSecure = functions.https.onCall(async (data) => {
  const orderId = String(data && data.orderId || "").trim();
  if (!orderId || orderId.length > 80) throw new functions.https.HttpsError("invalid-argument", "Falta el pedido.");
  const erpDb = getErpDb();
  for (const coleccion of ["pedidos_web", "pedidos"]) {
    const snap = await erpDb.collection(coleccion).where("numeroPedido", "==", orderId).limit(1).get();
    const gift = snap.empty ? null : (snap.docs[0].data() || {}).giftDetails;
    if (gift && gift.isGift) {
      const { isGift, recipientName, message, sticker, deliveryDate, deliveryEventLabel } = gift;
      return { giftDetails: { isGift, recipientName: recipientName || null, message: message || null,
        sticker: sticker || null, deliveryDate: deliveryDate || null, deliveryEventLabel: deliveryEventLabel || null } };
    }
  }
  throw new functions.https.HttpsError("not-found", "No se encontraron detalles de regalo para esta orden.");
});

// Reconciliación: si Kenta estuvo temporalmente caído después de capturar, el
// pago no se pierde ni depende de que el comprador vuelva a abrir la página.
exports.retryKentaPaymentCallbacks = onSchedule("every 5 minutes", async () => {
  const failed = await db.collection(KENTA_PAYMENT_META_COLLECTION)
    .where("callbackStatus", "==", "failed")
    .limit(50)
    .get();
  for (const metaDoc of failed.docs) {
    const meta = metaDoc.data() || {};
    const attempts = Number(meta.callbackAttempts || 0);
    if (attempts >= 20) continue;
    const linkSnap = await db.collection("enlaces_pago").doc(metaDoc.id).get();
    const link = linkSnap.exists ? (linkSnap.data() || {}) : null;
    if (!link || link.tipo !== ADVANCE_TYPE || link.estado !== "pagado") continue;
    try {
      await notifyKentaPaymentCompleted(metaDoc.id, link, meta);
      await metaDoc.ref.set({
        callbackStatus: "sent",
        callbackAttempts: attempts + 1,
        callbackAt: FieldValue.serverTimestamp(),
        callbackError: FieldValue.delete(),
      }, { merge: true });
    } catch (error) {
      await metaDoc.ref.set({
        callbackAttempts: attempts + 1,
        callbackError: String(error.message || error),
        callbackUpdatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    }
  }
});

// ════════════════════════════════════════════════════════════════════════════
// MÓDULO SORTEOS (server-authoritative, idempotente, contador con shards)
// El cliente NO escribe en /sorteos ni sus subcolecciones (las reglas lo bloquean):
// toda participación pasa por esta callable, que valida server-side el perfil, el
// estado del sorteo y el requisito de app. La página lee el doc del sorteo + los
// shards del contador (NO escanea /participantes) para minimizar lecturas en lives.
// ════════════════════════════════════════════════════════════════════════════

// Número de shards del contador de participantes (subcolección /contador/{0..N-1}).
// Debe coincidir con la constante que use el cliente al sumar los shards.
const SORTEO_CONTADOR_SHARDS = 10;

// Normaliza y recorta los DATOS que envía el formulario público de sorteos
// (nombre, apellidos, documento, teléfono, correo, etc.). Devuelve un objeto con
// strings limpios + `nombre` (nombre completo listo para mostrar). NO valida
// obligatoriedad: cada CF decide qué campos exige. Se usa tanto en la
// participación gratis como en la compra de tickets para capturar el lead.
// ¿La llamada viene de la app? La de antes (Capacitor) por su Origin; la de
// ahora (Expo) llama sin Origin desde el SDK nativo. Ver ./origenApp.js.
const { vieneDeLaApp } = require("./origenApp");

function sanitizarDatosSorteo(datos) {
  const d = datos && typeof datos === "object" ? datos : {};
  const s = (v) => (typeof v === "string" ? v.trim() : "");
  const nombres = s(d.nombres);
  const apellidos = s(d.apellidos);
  const nombre = `${nombres} ${apellidos}`.trim();
  return {
    nombres,
    apellidos,
    tipoDocumento: s(d.tipoDocumento) || "DNI",
    numeroDocumento: s(d.numeroDocumento),
    fechaNacimiento: s(d.fechaNacimiento),
    pais: s(d.pais) || "PE",
    telefono: s(d.telefono),
    correo: s(d.correo),
    nombre,
  };
}

// ── Participar en un sorteo GRATIS (onCall) ──────────────────────────────────
// params: { sorteoId:string, origenApp:bool, datos:{ nombres, apellidos,
//           tipoDocumento, numeroDocumento, fechaNacimiento, pais, telefono, correo } }
// Server-authoritative para el estado del sorteo y el contador. Los DATOS de
// contacto los aporta el FORMULARIO público (no se exige un perfil ya completo:
// la gente llega de lives sin perfil y hay que captar el lead ahí mismo). Se
// exige lo MÍNIMO para poder contactar al ganador (nombre, teléfono, documento).
// Idempotente: el doc participante tiene id=uid, reentrar es no-op.
exports.participarSorteoGratis = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const sorteoId = data && data.sorteoId;
  if (!sorteoId || typeof sorteoId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta sorteoId.");
  }
  // Si la sesión corre en el app: lo que dice el cliente, confirmado con el
  // origen de la llamada (vieneDeLaApp).
  const origenApp = vieneDeLaApp(data, context);
  // Datos del participante que llegan del formulario público (recortados).
  const datos = sanitizarDatosSorteo(data && data.datos);

  const sorteoRef = db.collection("sorteos").doc(sorteoId);
  const participanteRef = sorteoRef.collection("participantes").doc(uid);
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);

  // 1) El sorteo debe existir, estar activo y ser gratis.
  const sorteoSnap = await sorteoRef.get();
  if (!sorteoSnap.exists) {
    throw new functions.https.HttpsError("not-found", "El sorteo no existe.");
  }
  const sorteo = sorteoSnap.data();
  if (sorteo.estado !== "activo") {
    throw new functions.https.HttpsError("failed-precondition", "El sorteo no está activo.");
  }
  // Fuera de sus fechas (fechaInicio/fechaFin del admin) tampoco acepta nada.
  if (mensajeFueraDeFechas(sorteo)) {
    throw new functions.https.HttpsError("failed-precondition", mensajeFueraDeFechas(sorteo));
  }
  if (sorteo.tipo === "pagado") {
    throw new functions.https.HttpsError("failed-precondition", "este sorteo requiere comprar ticket");
  }
  if (sorteo.tipo !== "gratis") {
    throw new functions.https.HttpsError("failed-precondition", "Tipo de sorteo no válido.");
  }

  // 2) Datos de contacto: los aporta el FORMULARIO. El correo cae al del perfil o
  //    al del token si el formulario no lo trae. Se lee el perfil solo como
  //    fallback y para completarlo (captura de lead), NUNCA como gate.
  let perfil = {};
  try {
    const userSnap = await userRef.get();
    if (userSnap.exists) perfil = userSnap.data() || {};
  } catch (e) {
    console.warn("participarSorteoGratis: no se pudo leer el perfil (se continúa):", e.message);
  }
  const telefono = datos.telefono || (perfil.phone ? String(perfil.phone).trim() : "");
  const dni = datos.numeroDocumento || (perfil.dni ? String(perfil.dni).trim() : "");
  const correo =
    datos.correo ||
    perfil.email ||
    (context.auth && context.auth.token && context.auth.token.email) ||
    "";
  const nombre =
    datos.nombre || (perfil.displayName && String(perfil.displayName).trim()) || correo || "Participante";

  // Mínimo para contactar al ganador: nombre + teléfono + documento.
  if (!datos.nombres || !telefono || !dni) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Completa tus datos para participar (nombre, teléfono y documento).",
    );
  }

  // Captura de lead (marketing): completa el perfil con lo que falte, sin pisar
  // datos ya existentes. Best-effort: jamás rompe la participación.
  try {
    const parche = {};
    if (!perfil.phone && telefono) parche.phone = telefono;
    if (!perfil.dni && dni) parche.dni = dni;
    if (!perfil.displayName && datos.nombre) parche.displayName = datos.nombre;
    if (!perfil.documentType && datos.tipoDocumento) parche.documentType = datos.tipoDocumento;
    if (Object.keys(parche).length > 0) await userRef.set(parche, { merge: true });
  } catch (e) {
    console.warn("participarSorteoGratis: no se pudo capturar el lead en el perfil:", e.message);
  }

  // 3) Requisito de app.
  //    - "obligatorio": debe entrar desde el app.
  //    - "chanceExtra": +1 chance si entra desde el app.
  //    - "opcional": sin efecto.
  const requisitoApp = sorteo.requisitoApp;
  if (requisitoApp === "obligatorio" && !origenApp) {
    throw new functions.https.HttpsError("failed-precondition", "debes entrar desde el app");
  }
  const chanceExtraApp = requisitoApp === "chanceExtra" && origenApp ? 1 : 0;

  // 4) Transacción idempotente: si ya participa, no-op; si no, crea el doc
  //    participante (id=uid) e incrementa un shard aleatorio del contador.
  const shardIndex = Math.floor(Math.random() * SORTEO_CONTADOR_SHARDS);
  const shardRef = sorteoRef.collection("contador").doc(String(shardIndex));

  try {
    return await db.runTransaction(async (t) => {
      const pSnap = await t.get(participanteRef);
      if (pSnap.exists) {
        // Idempotencia: reentrar NO duplica ni recuenta.
        return { ok: true, yaParticipa: true, participacion: pSnap.data() };
      }

      const chancesBase = 1;
      const chancesExtra = chanceExtraApp;
      const chancesTotal = chancesBase + chancesExtra;

      const participacion = {
        uid,
        nombre,
        nombres: datos.nombres,
        apellidos: datos.apellidos,
        tipoDocumento: datos.tipoDocumento,
        numeroDocumento: dni,
        fechaNacimiento: datos.fechaNacimiento || null,
        pais: datos.pais,
        telefono,
        correo,
        dni,
        tickets: 0,          // gratis: sin tickets
        ticketsPagados: 0,
        chancesBase,
        chancesExtra,
        chancesTotal,
        origenApp,
        estado: "elegible",
        createdAt: FieldValue.serverTimestamp(),
      };

      t.set(participanteRef, participacion);
      // Contador con shards: +1 en un shard aleatorio (evita hot-doc en lives).
      // merge:true crea el shard si aún no existe (count arranca en 1).
      t.set(shardRef, { count: FieldValue.increment(1) }, { merge: true });
      // Denormalizado aproximado en el doc del sorteo (solo referencia rápida).
      t.set(sorteoRef, { contadorParticipantes: FieldValue.increment(1) }, { merge: true });

      return { ok: true, yaParticipa: false, participacion };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("participarSorteoGratis error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo registrar la participación.");
  }
});

// ════════════════════════════════════════════════════════════════════════════
// SORTEOS — TICKETS PAGADOS (server-authoritative, idempotente)
// El precio del ticket se toma SIEMPRE del doc del sorteo server-side
// (precioTicket * cantidad); NUNCA del cliente. Un ticket queda pagoConfirmado
// SOLO cuando el pago se confirma server-side (webhook/captura), reusando los
// locks de idempotencia ya existentes (culqiCharges / culqiWebhookEvents /
// paypalCaptureId). El cliente jamás escribe pagoConfirmado.
// ════════════════════════════════════════════════════════════════════════════

// Máximo de tickets por compra (evita intents absurdos; ajusta si hace falta).
const SORTEO_MAX_TICKETS_POR_COMPRA = 100;

/**
 * Relee el precio del ticket de un sorteo y valida que sea comprable AHORA.
 * Devuelve { sorteoRef, sorteo, precioCentimos, montoCentimos } o lanza HttpsError.
 * El monto se calcula en CÉNTIMOS (precioTicket*100*cantidad) para casar con Culqi.
 */
async function leerPrecioTicketSorteo(sorteoId, cantidad) {
  if (!sorteoId || typeof sorteoId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta sorteoId.");
  }
  const n = Number(cantidad);
  if (!Number.isInteger(n) || n <= 0 || n > SORTEO_MAX_TICKETS_POR_COMPRA) {
    throw new functions.https.HttpsError("invalid-argument", "Cantidad de tickets inválida.");
  }
  const sorteoRef = db.collection("sorteos").doc(sorteoId);
  const snap = await sorteoRef.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError("not-found", "El sorteo no existe.");
  }
  const sorteo = snap.data();
  if (sorteo.estado !== "activo") {
    throw new functions.https.HttpsError("failed-precondition", "El sorteo no está activo.");
  }
  // Fuera de sus fechas (fechaInicio/fechaFin del admin) tampoco acepta nada.
  if (mensajeFueraDeFechas(sorteo)) {
    throw new functions.https.HttpsError("failed-precondition", mensajeFueraDeFechas(sorteo));
  }
  if (sorteo.tipo !== "pagado") {
    throw new functions.https.HttpsError("failed-precondition", "Este sorteo no vende tickets.");
  }
  // Precio autoritativo: SIEMPRE del doc del sorteo (regla dura de dinero).
  const precioTicket = Number(sorteo.precioTicket);
  if (!Number.isFinite(precioTicket) || precioTicket <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "El sorteo no tiene un precio de ticket válido.");
  }
  const precioCentimos = Math.round(precioTicket * 100);
  const montoCentimos = precioCentimos * n;
  if (montoCentimos <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "Monto de tickets inválido.");
  }
  return { sorteoRef, sorteo, cantidad: n, precioTicket, precioCentimos, montoCentimos };
}

// ── comprarTicketSorteoSecure({ sorteoId, cantidad }) ──────────────────────────
// Crea una INTENCIÓN de compra: doc sorteos/{id}/tickets/{ticketId} con
// pagoConfirmado=false y participanteUid=uid. NO cobra aquí: solo prepara y
// devuelve el monto server-side + la metadata para casar el pago (Culqi/PayPal).
// El monto que se devuelve es SIEMPRE el recalculado del doc del sorteo.
exports.comprarTicketSorteoSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const sorteoId = data && data.sorteoId;
  const cantidad = data && data.cantidad;

  // Precio y validaciones 100% server-side (precioTicket*cantidad, en céntimos).
  const { sorteoRef, sorteo, cantidad: n, precioCentimos, montoCentimos } =
    await leerPrecioTicketSorteo(sorteoId, cantidad);
  // Un sorteo solo para la app tampoco vende tickets desde la web (antes, sí).
  if (sorteo.requisitoApp === "obligatorio" && !vieneDeLaApp(data, context)) {
    throw new functions.https.HttpsError("failed-precondition", "debes entrar desde el app");
  }

  // Datos del comprador: PRIORIZA el formulario público (captura el lead aunque
  // no tenga perfil completo); cae al perfil del portal como respaldo. Estos
  // datos NO influyen en el MONTO (que ya se calculó server-side arriba): son
  // solo para casar el ticket y contactar al ganador.
  const datos = sanitizarDatosSorteo(data && data.datos);
  let perfil = {};
  try {
    const uSnap = await db.collection(PORTAL_USERS_COLLECTION).doc(uid).get();
    if (uSnap.exists) perfil = uSnap.data() || {};
  } catch (e) {
    console.warn("comprarTicketSorteoSecure: no se pudo leer el perfil (se continúa):", e.message);
  }
  const correo = datos.correo || perfil.email || null;
  const telefono = datos.telefono || perfil.phone || null;
  const dni = datos.numeroDocumento || perfil.dni || null;
  const nombre = datos.nombre || perfil.displayName || correo || "Participante";

  // Captura de lead best-effort (no rompe la compra si falla).
  try {
    const parche = {};
    if (!perfil.phone && telefono) parche.phone = telefono;
    if (!perfil.dni && dni) parche.dni = dni;
    if (!perfil.displayName && datos.nombre) parche.displayName = datos.nombre;
    if (Object.keys(parche).length > 0) {
      await db.collection(PORTAL_USERS_COLLECTION).doc(uid).set(parche, { merge: true });
    }
  } catch (e) {
    console.warn("comprarTicketSorteoSecure: no se pudo capturar el lead:", e.message);
  }

  // Crea el doc de INTENCIÓN (pagoConfirmado=false). id autogenerado = ticketId.
  const ticketRef = sorteoRef.collection("tickets").doc();
  const ticketId = ticketRef.id;
  await ticketRef.set({
    sorteoId,
    participanteUid: uid,
    nombre,
    nombres: datos.nombres || null,
    apellidos: datos.apellidos || null,
    tipoDocumento: datos.tipoDocumento || null,
    fechaNacimiento: datos.fechaNacimiento || null,
    pais: datos.pais || null,
    correo,
    telefono,
    dni,
    cantidad: n,
    montoCentimos,               // monto autoritativo (céntimos) esperado para este intent
    moneda: sorteo.moneda || "PEN",
    pagoId: null,                // se rellena al confirmar (chargeId / captureId)
    metodoPago: null,            // "culqi" | "paypal" (se fija al confirmar)
    pagoConfirmado: false,       // SOLO el servidor lo pone en true (webhook/captura)
    asignadoPor: "pago",
    createdAt: FieldValue.serverTimestamp(),
  });

  // Metadata que el cliente debe reenviar al iniciar el pago para casar el webhook/
  // captura con este intent. tipo:"sorteo" activa el branch de confirmación.
  const metadata = {
    tipo: "sorteo",
    sorteoId: String(sorteoId),
    ticketId: String(ticketId),
    uid: String(uid),
  };

  return {
    ok: true,
    sorteoId: String(sorteoId),
    ticketId,
    cantidad: n,
    // Monto SERVER-SIDE. Céntimos para Culqi; en soles (2 decimales) para display/PayPal.
    montoCentimos,
    monto: Number((montoCentimos / 100).toFixed(2)),
    moneda: sorteo.moneda || "PEN",
    // Reenviar TAL CUAL como metadata del cargo Culqi / custom del PayPal.
    metadata,
  };
});

/**
 * CONFIRMACIÓN server-side de un ticket de sorteo. Se invoca desde los puntos de
 * ÉXITO de pago YA EXISTENTES (processCulqiPayment, culqiWebhook,
 * capturePaypalOrderSecure) cuando metadata.tipo === "sorteo". Es IDEMPOTENTE:
 * - Cada punto de pago ya está protegido por su propio lock (culqiCharges/{tokenId},
 *   culqiWebhookEvents/{chargeId}, pedidos_web.paypalCaptureId), así que este helper
 *   solo corre una vez por cobro real. Además, dentro de la transacción se comprueba
 *   ticket.pagoConfirmado y ticket.pagoId para no doblar increments si dos vías
 *   (p.ej. processCulqiPayment + webhook) llegaran a confirmar el mismo cargo.
 *
 * Efectos (en una sola transacción sobre el ticket + el participante):
 *   - marca el ticket pagoConfirmado=true, pagoId, metodoPago.
 *   - crea el participante (id=uid) si no existía, con ticketsPagados=cantidad,
 *     chancesBase=1, chancesTotal=1+cantidad, estado="elegible" (+ increment del
 *     contador shard SOLO si es nuevo); si ya existía, incrementa ticketsPagados y
 *     chancesTotal con FieldValue.increment(cantidad).
 *
 * BEST-EFFORT: nunca lanza (el cobro ya ocurrió). Loguea y retorna en cualquier fallo.
 *
 * @param {object} p
 * @param {object} p.metadata metadata del cargo (debe traer tipo/sorteoId/ticketId/uid)
 * @param {string} p.pagoId   chargeId de Culqi o captureId de PayPal
 * @param {"culqi"|"paypal"} p.metodoPago
 */
async function confirmarTicketSorteoDesdePago({ metadata, pagoId, metodoPago } = {}) {
  try {
    const meta = metadata || {};
    if (meta.tipo !== "sorteo") return; // no es un pago de sorteo: no hace nada
    const sorteoId = meta.sorteoId ? String(meta.sorteoId) : null;
    const ticketId = meta.ticketId ? String(meta.ticketId) : null;
    const uid = meta.uid ? String(meta.uid) : null;
    if (!sorteoId || !ticketId || !uid) {
      console.warn("confirmarTicketSorteoDesdePago: metadata de sorteo incompleta:", meta);
      return;
    }

    const sorteoRef = db.collection("sorteos").doc(sorteoId);
    const ticketRef = sorteoRef.collection("tickets").doc(ticketId);
    const participanteRef = sorteoRef.collection("participantes").doc(uid);
    // Shard aleatorio para el contador (solo se toca si el participante es NUEVO).
    const shardIndex = Math.floor(Math.random() * SORTEO_CONTADOR_SHARDS);
    const shardRef = sorteoRef.collection("contador").doc(String(shardIndex));

    await db.runTransaction(async (t) => {
      const tSnap = await t.get(ticketRef);
      if (!tSnap.exists) {
        console.warn(`confirmarTicketSorteoDesdePago: ticket ${sorteoId}/${ticketId} no existe.`);
        return;
      }
      const ticket = tSnap.data() || {};
      // IDEMPOTENCIA: si este mismo cobro ya confirmó el ticket, no se recuenta.
      if (ticket.pagoConfirmado === true && ticket.pagoId === String(pagoId)) {
        return;
      }
      // Si el ticket ya está confirmado por OTRO pagoId, es una anomalía: no se
      // vuelve a incrementar (evita doble crédito). Se registra en log.
      if (ticket.pagoConfirmado === true) {
        console.warn(
          `confirmarTicketSorteoDesdePago: ticket ${sorteoId}/${ticketId} ya confirmado ` +
          `por pagoId ${ticket.pagoId}; llega ${pagoId}. Se ignora (sin doble crédito).`
        );
        return;
      }

      const cantidad = Number(ticket.cantidad) || 0;
      if (cantidad <= 0) {
        console.warn(`confirmarTicketSorteoDesdePago: ticket ${sorteoId}/${ticketId} con cantidad inválida.`);
      }

      // Lee el participante DENTRO de la transacción (create-or-increment).
      const pSnap = await t.get(participanteRef);

      // 1) Marca el ticket como PAGADO (server-side, único punto que lo hace true).
      t.set(ticketRef, {
        pagoConfirmado: true,
        pagoId: String(pagoId),
        metodoPago: metodoPago || ticket.metodoPago || null,
        confirmadoAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      if (pSnap.exists) {
        // 2a) Participante YA existe: incrementa tickets y chances (increment atómico).
        t.set(participanteRef, {
          ticketsPagados: FieldValue.increment(cantidad),
          chancesTotal: FieldValue.increment(cantidad),
          estado: "elegible",
        }, { merge: true });
        // No se toca el contador de participantes (no es nuevo).
      } else {
        // 2b) Participante NUEVO (compró sin haber "participado" antes): se CREA con
        //     snapshot de datos del ticket. chancesBase=1, chancesTotal=1+cantidad.
        const chancesBase = 1;
        t.set(participanteRef, {
          uid,
          nombre: ticket.nombre || ticket.correo || "Participante",
          nombres: ticket.nombres || null,
          apellidos: ticket.apellidos || null,
          tipoDocumento: ticket.tipoDocumento || null,
          numeroDocumento: ticket.dni || null,
          fechaNacimiento: ticket.fechaNacimiento || null,
          pais: ticket.pais || null,
          telefono: ticket.telefono || null,
          correo: ticket.correo || null,
          dni: ticket.dni || null,
          tickets: 0,
          ticketsPagados: cantidad,
          chancesBase,
          chancesExtra: 0,
          chancesTotal: chancesBase + cantidad,
          origenApp: false,
          estado: "elegible",
          createdAt: FieldValue.serverTimestamp(),
        });
        // Contador con shards: +1 SOLO al crear un participante nuevo.
        t.set(shardRef, { count: FieldValue.increment(1) }, { merge: true });
        t.set(sorteoRef, { contadorParticipantes: FieldValue.increment(1) }, { merge: true });
      }
    });
  } catch (e) {
    // BEST-EFFORT: el cobro ya se confirmó server-side; nunca se propaga el error.
    console.error("confirmarTicketSorteoDesdePago: error (ignorado, pago ya confirmado):", e);
  }
}

// ── asignarTicketsManual({ sorteoId, correo?, telefono?, dni?, cantidad }) ─────
// Callable SOLO admin. Suma tickets PAGADOS a un participante de forma manual
// (el admin confirma el pago offline). NO cobra ni toca montos de pedidos.
// Resuelve el uid del destinatario SIN crear cuentas fantasma:
//   (a) primero busca un participante EXISTENTE en el sorteo por correo/telefono/dni;
//   (b) si no, busca una cuenta existente en portal_clientes_users;
//   (c) si no se resuelve ningún uid, falla con failed-precondition (mensaje claro).
// Con el uid: UPSERT del participante (increment si existe, crea si no) + doc de
// auditoría del ticket, todo en una transacción. Devuelve { ok, uid, cantidad }.
exports.asignarTicketsManual = functions.https.onCall(async (data, context) => {
  // 1) Autorización: autenticado + admin (claim o puente adminUsers).
  requireAuth(context);
  if (!(await callerIsAdmin(context, ["campanas"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede asignar tickets.");
  }
  const adminUid = context.auth.uid;

  // 2) Validaciones de entrada.
  const sorteoId = data && data.sorteoId;
  if (!sorteoId || typeof sorteoId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta sorteoId.");
  }
  const cantidad = Number(data && data.cantidad);
  if (!Number.isInteger(cantidad) || cantidad <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "La cantidad debe ser un entero mayor a 0.");
  }
  // Normaliza los identificadores: correo lowercase/trim; teléfono y dni sin espacios.
  const correoRaw = data && data.correo;
  const telefonoRaw = data && data.telefono;
  const dniRaw = data && data.dni;
  const correo = correoRaw ? String(correoRaw).trim().toLowerCase() : null;
  const telefono = telefonoRaw ? String(telefonoRaw).replace(/\s+/g, "") : null;
  const dni = dniRaw ? String(dniRaw).replace(/\s+/g, "") : null;
  if (!correo && !telefono && !dni) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Indica al menos correo, teléfono o DNI del participante."
    );
  }

  const sorteoRef = db.collection("sorteos").doc(sorteoId);
  const participantesCol = sorteoRef.collection("participantes");

  // 3) RESOLVER el uid del destinatario (sin crear cuentas fantasma).
  let uid = null;
  // Snapshot de datos del perfil (para poblar el participante si es nuevo).
  let perfil = { nombre: null, correo: correo, telefono: telefono, dni: dni };

  // (a) Participante EXISTENTE en el sorteo. Queries de un solo campo, secuenciales.
  //     El id del doc participante es el uid, así que basta con hallar el doc.
  try {
    const consultas = [];
    if (correo) consultas.push(["correo", correo]);
    if (telefono) consultas.push(["telefono", telefono]);
    if (dni) consultas.push(["dni", dni]);
    for (const [campo, valor] of consultas) {
      const snap = await participantesCol.where(campo, "==", valor).limit(1).get();
      if (!snap.empty) {
        const doc = snap.docs[0];
        uid = doc.id;
        const p = doc.data() || {};
        perfil = {
          nombre: p.nombre || perfil.nombre,
          correo: p.correo || correo,
          telefono: p.telefono || telefono,
          dni: p.dni || dni,
        };
        break;
      }
    }
  } catch (e) {
    console.warn("asignarTicketsManual: fallo buscando participante existente:", e.message);
  }

  // (b) Cuenta EXISTENTE en portal_clientes_users (email/phone/dni). Secuencial.
  if (!uid) {
    try {
      const consultas = [];
      if (correo) consultas.push(["email", correo]);
      if (telefono) consultas.push(["phone", telefono]);
      if (dni) consultas.push(["dni", dni]);
      for (const [campo, valor] of consultas) {
        const snap = await db.collection(PORTAL_USERS_COLLECTION).where(campo, "==", valor).limit(1).get();
        if (!snap.empty) {
          const doc = snap.docs[0];
          uid = doc.id;
          const u = doc.data() || {};
          perfil = {
            nombre: (u.displayName && String(u.displayName).trim()) || u.email || perfil.nombre,
            correo: u.email || correo,
            telefono: u.phone || telefono,
            dni: u.dni || dni,
          };
          break;
        }
      }
    } catch (e) {
      console.warn("asignarTicketsManual: fallo buscando cuenta en portal:", e.message);
    }
  }

  // (c) No se resolvió ningún uid: no se crean cuentas fantasma.
  if (!uid) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "No se encontró un usuario con esos datos. Pídele que inicie sesión en WALA primero."
    );
  }

  // 4) UPSERT del participante + doc de auditoría del ticket, en una transacción.
  //    Acción admin única: no requiere lock estricto, pero se envuelve en tx por
  //    consistencia (marca los tickets como PAGADOS/elegibles; pago offline).
  const participanteRef = participantesCol.doc(uid);
  const ticketRef = sorteoRef.collection("tickets").doc();
  const shardIndex = Math.floor(Math.random() * SORTEO_CONTADOR_SHARDS);
  const shardRef = sorteoRef.collection("contador").doc(String(shardIndex));

  try {
    await db.runTransaction(async (t) => {
      const pSnap = await t.get(participanteRef);

      if (pSnap.exists) {
        // Participante YA existe: increment atómico de tickets y chances.
        t.set(participanteRef, {
          ticketsPagados: FieldValue.increment(cantidad),
          chancesTotal: FieldValue.increment(cantidad),
          estado: "elegible",
        }, { merge: true });
        // No se toca el contador (no es nuevo).
      } else {
        // Participante NUEVO: se CREA con snapshot del perfil. chancesBase=1.
        const chancesBase = 1;
        t.set(participanteRef, {
          uid,
          nombre: perfil.nombre || perfil.correo || "Participante",
          telefono: perfil.telefono || null,
          correo: perfil.correo || null,
          dni: perfil.dni || null,
          tickets: 0,
          ticketsPagados: cantidad,
          chancesBase,
          chancesExtra: 0,
          chancesTotal: chancesBase + cantidad,
          origenApp: false,
          estado: "elegible",
          createdAt: FieldValue.serverTimestamp(),
        });
        // Contador con shards: +1 SOLO al crear un participante nuevo.
        t.set(shardRef, { count: FieldValue.increment(1) }, { merge: true });
        t.set(sorteoRef, { contadorParticipantes: FieldValue.increment(1) }, { merge: true });
      }

      // Doc de AUDITORÍA: ticket manual ya confirmado (pago offline por el admin).
      t.set(ticketRef, {
        sorteoId,
        participanteUid: uid,
        cantidad,
        pagoConfirmado: true,
        metodoPago: "manual",
        asignadoPor: "admin",
        asignadoPorUid: adminUid,
        createdAt: FieldValue.serverTimestamp(),
      });
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("asignarTicketsManual error:", e);
    throw new functions.https.HttpsError("internal", "No se pudieron asignar los tickets.");
  }

  return { ok: true, uid, cantidad };
});

// ── PayPal para TICKETS de sorteo ─────────────────────────────────────────────
// Par dedicado que NO toca el flujo PayPal de pedidos (createPaypalOrderSecure /
// capturePaypalOrderSecure siguen intactos, regla dura #1). El monto USD se deriva
// del PRECIO DEL TICKET en PEN (recalculado server-side desde el doc del sorteo) con
// la misma tasa config/fx que usa el resto de la app. reference_id = ticketId, para
// casar la captura con el intent. La confirmación reusa confirmarTicketSorteoDesdePago.

// Convierte un monto en céntimos PEN a USD (formato PayPal "12.34") con config/fx.
async function penCentimosAUsd(montoCentimos) {
  const penTotal = Number(montoCentimos) / 100;
  if (!Number.isFinite(penTotal) || penTotal <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "Monto PEN inválido para conversión.");
  }
  const fxSnap = await db.collection("config").doc("fx").get();
  if (!fxSnap.exists) {
    throw new functions.https.HttpsError("failed-precondition", "Tipo de cambio no disponible (config/fx).");
  }
  const fx = fxSnap.data() || {};
  const penPerUsd = Number(fx.penPerUsd);
  const margin = Number.isFinite(Number(fx.margin)) ? Number(fx.margin) : 0;
  if (!Number.isFinite(penPerUsd) || penPerUsd <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "Tipo de cambio inválido (penPerUsd).");
  }
  const usd = ((penTotal / penPerUsd) * (1 + margin)).toFixed(2);
  if (!(Number(usd) > 0)) {
    throw new functions.https.HttpsError("failed-precondition", "Monto USD calculado inválido.");
  }
  return usd;
}

// createPaypalTicketSorteoSecure({ sorteoId, ticketId }): crea la orden PayPal para
// un ticket ya intencionado. Relee el intent (para la cantidad) y el precio del
// sorteo (server-side); devuelve { orderID, amountUsd, sorteoId, ticketId }.
exports.createPaypalTicketSorteoSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const sorteoId = data && data.sorteoId;
  const ticketId = data && data.ticketId;
  if (!sorteoId || !ticketId) {
    throw new functions.https.HttpsError("invalid-argument", "Faltan sorteoId/ticketId.");
  }

  // El intent debe existir, pertenecer al usuario y no estar ya pagado.
  const ticketRef = db.collection("sorteos").doc(String(sorteoId))
    .collection("tickets").doc(String(ticketId));
  const tSnap = await ticketRef.get();
  if (!tSnap.exists) {
    throw new functions.https.HttpsError("not-found", "El ticket no existe.");
  }
  const ticket = tSnap.data() || {};
  if (ticket.participanteUid !== uid) {
    throw new functions.https.HttpsError("permission-denied", "Este ticket no es tuyo.");
  }
  if (ticket.pagoConfirmado === true) {
    throw new functions.https.HttpsError("already-exists", "Este ticket ya está pagado.");
  }

  // Monto autoritativo: precioTicket*cantidad del doc del sorteo (no del ticket ni del cliente).
  const { montoCentimos } = await leerPrecioTicketSorteo(String(sorteoId), Number(ticket.cantidad));
  const usd = await penCentimosAUsd(montoCentimos);

  const accessToken = await getPaypalAccessToken();
  const resp = await fetch(`${paypalApiBase()}/v2/checkout/orders`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{
        // reference_id/custom_id ligan la orden con el ticket para validar al capturar.
        reference_id: String(ticketId),
        custom_id: String(ticketId),
        description: `Ticket(s) sorteo #${sorteoId}`,
        amount: { currency_code: "USD", value: usd },
      }],
    }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.id) {
    console.error("createPaypalTicketSorteoSecure: PayPal rechazó la creación:", resp.status, json);
    throw new functions.https.HttpsError("internal", "PayPal no pudo crear la orden.");
  }
  return { orderID: json.id, amountUsd: usd, sorteoId: String(sorteoId), ticketId: String(ticketId) };
});

// capturePaypalTicketSorteoSecure({ orderID, sorteoId, ticketId }): captura, valida
// COMPLETED + USD esperado + reference_id, y SOLO entonces confirma el ticket
// server-side (idempotente por captureId dentro de confirmarTicketSorteoDesdePago).
exports.capturePaypalTicketSorteoSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const orderID = data && data.orderID;
  const sorteoId = data && data.sorteoId;
  const ticketId = data && data.ticketId;
  if (!orderID || !sorteoId || !ticketId) {
    throw new functions.https.HttpsError("invalid-argument", "Faltan orderID/sorteoId/ticketId.");
  }

  // Re-lee el intent y re-valida propiedad + monto esperado ANTES de aceptar la captura.
  const ticketRef = db.collection("sorteos").doc(String(sorteoId))
    .collection("tickets").doc(String(ticketId));
  const tSnap = await ticketRef.get();
  if (!tSnap.exists) {
    throw new functions.https.HttpsError("not-found", "El ticket no existe.");
  }
  const ticket = tSnap.data() || {};
  if (ticket.participanteUid !== uid) {
    throw new functions.https.HttpsError("permission-denied", "Este ticket no es tuyo.");
  }
  const { montoCentimos } = await leerPrecioTicketSorteo(String(sorteoId), Number(ticket.cantidad));
  const expectedUsd = await penCentimosAUsd(montoCentimos);

  const accessToken = await getPaypalAccessToken();
  const resp = await fetch(
    `${paypalApiBase()}/v2/checkout/orders/${encodeURIComponent(orderID)}/capture`,
    {
      method: "POST",
      headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }
  );
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    console.error("capturePaypalTicketSorteoSecure: PayPal rechazó la captura:", resp.status, json);
    throw new functions.https.HttpsError("internal", "PayPal no pudo capturar la orden.");
  }
  if (json.status !== "COMPLETED") {
    throw new functions.https.HttpsError("failed-precondition", `El pago no se completó (status: ${json.status}).`);
  }

  const pu = (json.purchase_units && json.purchase_units[0]) || {};
  const capture = (pu.payments && pu.payments.captures && pu.payments.captures[0]) || {};
  const captureStatus = capture.status;
  const capturedValue = capture.amount && capture.amount.value;
  const capturedCurrency = capture.amount && capture.amount.currency_code;
  const captureId = capture.id || null;
  const refId = pu.reference_id || pu.custom_id || null;

  if (captureStatus !== "COMPLETED") {
    throw new functions.https.HttpsError("failed-precondition", `La captura no se completó (status: ${captureStatus}).`);
  }
  if (capturedCurrency !== "USD") {
    throw new functions.https.HttpsError("failed-precondition", `Moneda inesperada en la captura: ${capturedCurrency}.`);
  }
  if (Math.abs(Number(capturedValue) - Number(expectedUsd)) > 0.01) {
    console.error(
      `capturePaypalTicketSorteoSecure: monto capturado (${capturedValue}) != esperado (${expectedUsd}) ` +
      `para ticket ${sorteoId}/${ticketId}.`
    );
    throw new functions.https.HttpsError("failed-precondition", "El monto capturado no coincide con el del ticket.");
  }
  if (refId && String(refId) !== String(ticketId)) {
    console.error(`capturePaypalTicketSorteoSecure: reference_id (${refId}) != ticketId (${ticketId}).`);
    throw new functions.https.HttpsError("failed-precondition", "La orden de PayPal no corresponde a este ticket.");
  }

  // Confirmación server-side del ticket (idempotente por captureId).
  await confirmarTicketSorteoDesdePago({
    metadata: { tipo: "sorteo", sorteoId: String(sorteoId), ticketId: String(ticketId), uid: String(uid) },
    pagoId: captureId ? String(captureId) : String(orderID),
    metodoPago: "paypal",
  });

  return {
    success: true,
    status: "COMPLETED",
    captureId,
    amountUsd: capturedValue,
    sorteoId: String(sorteoId),
    ticketId: String(ticketId),
  };
});

// ════════════════════════════════════════════════════════════════════════════
// SORTEOS — CIERRE / DECISIÓN DE GANADORES (server-authoritative, AUDITABLE)
// El RNG y la elegibilidad viven SOLO aquí. El cliente NUNCA decide ganadores ni
// suma sus propias chances directamente. Toda evidencia (semilla + hash del pool +
// ganadores) queda guardada en sorteos/{id}/sorteos_realizados/{drawId} para poder
// reproducir y auditar el sorteo. No se tocan pagos ni montos (regla dura #6).
// ════════════════════════════════════════════════════════════════════════════

// Tamaño de página al leer TODA la subcolección /participantes server-side.
const SORTEO_PARTICIPANTES_PAGE_SIZE = 300;

// ── Lee TODOS los participantes de un sorteo paginando (patrón fetchAllPaged) ──
// Ordena por __name__ (el id del doc = uid) y avanza con startAfter(doc). No carga
// toda la colección de golpe. Devuelve un array plano de { uid, ...data }.
async function leerTodosLosParticipantes(participantesCol) {
  const out = [];
  const base = participantesCol
    .orderBy(admin.firestore.FieldPath.documentId())
    .limit(SORTEO_PARTICIPANTES_PAGE_SIZE);
  let cursor = null;
  // Bucle de paginación: se detiene cuando una página devuelve < PAGE_SIZE docs.
  for (; ;) {
    let q = base;
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    if (snap.empty) break;
    snap.docs.forEach((doc) => out.push({ uid: doc.id, ...doc.data() }));
    if (snap.size < SORTEO_PARTICIPANTES_PAGE_SIZE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return out;
}

// ── DRBG determinista sembrado con SHA-256 (azar SEGURO y reproducible) ────────
// A partir de una semilla hex (crypto.randomBytes) produce enteros deterministas.
// Cada llamada mezcla un contador monótono en el hash, de modo que la secuencia es
// reproducible a partir de la semilla (auditable) pero imposible de predecir sin
// ella. Se usa rechazo de módulo para no sesgar el rango [0, max).
function crearDrbgSha256(seed) {
  let contador = 0;
  // Devuelve 6 bytes (48 bits) de entropía por paso, derivados de sha256(seed|contador).
  function siguienteEntero48() {
    const h = crypto.createHash("sha256").update(`${seed}|${contador}`).digest();
    contador += 1;
    // Toma 6 bytes → entero seguro (< 2^48, dentro de Number.MAX_SAFE_INTEGER).
    return h.readUIntBE(0, 6);
  }
  // Entero uniforme en [0, max) por rechazo de módulo (evita sesgo de baja magnitud).
  return function nextIntBelow(max) {
    const m = Math.floor(max);
    if (!Number.isInteger(m) || m <= 0) return 0;
    const RANGE = 281474976710656; // 2^48
    const limite = RANGE - (RANGE % m); // mayor múltiplo de m que cabe en 2^48
    let x = siguienteEntero48();
    while (x >= limite) x = siguienteEntero48(); // rechaza para no sesgar
    return x % m;
  };
}

// ── Selección PONDERADA SIN REEMPLAZO ─────────────────────────────────────────
// pool: [{ uid, peso, ...datos }] con peso >= 1. Elige N ganadores: en cada paso
// se sortea un ganador con probabilidad proporcional a su peso, se quita del pool
// y se renormaliza (el peso total baja). Usa el DRBG para el punto de corte.
function elegirGanadoresPonderado(pool, n, nextIntBelow) {
  const restante = pool.slice(); // copia mutable
  const ganadores = [];
  const cuantos = Math.min(n, restante.length);
  for (let k = 0; k < cuantos; k += 1) {
    // Peso total del pool restante (entero: los pesos son enteros >= 1).
    let total = 0;
    for (const p of restante) total += p.peso;
    if (total <= 0) break;
    // Punto de corte uniforme en [0, total); se recorre acumulando pesos.
    const corte = nextIntBelow(total);
    let acc = 0;
    let idx = restante.length - 1; // fallback defensivo (último)
    for (let i = 0; i < restante.length; i += 1) {
      acc += restante[i].peso;
      if (corte < acc) { idx = i; break; }
    }
    ganadores.push(restante[idx]);
    restante.splice(idx, 1); // SIN reemplazo: se quita del pool y se renormaliza
  }
  return ganadores;
}

// ── decidirGanadoresSorteo({ sorteoId, numGanadores?, excluirUids? }) ──────────
// Callable SOLO admin. Lee TODOS los participantes server-side, filtra elegibles,
// arma el pool ponderado (peso = max(1, chancesTotal)), sortea N ganadores SIN
// reemplazo con RNG SEGURO y guarda evidencia auditable. Idempotente: cada llamada
// crea un draw nuevo (drawId propio) protegido por lock t.create.
// - Cierre normal: marca ganadores estado="ganador", fija sorteos/{id}.ganadores y
//   estado="cerrado".
// - Re-sorteo (viene excluirUids): AGREGA los nuevos ganadores a los existentes sin
//   volver a cerrar (el sorteo ya estaba cerrado).
exports.decidirGanadoresSorteo = functions.https.onCall(async (data, context) => {
  // 1) Autorización: autenticado + admin.
  requireAuth(context);
  if (!(await callerIsAdmin(context, ["campanas"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede decidir ganadores.");
  }
  const adminUid = context.auth.uid;

  // 2) Validaciones de entrada.
  const sorteoId = data && data.sorteoId;
  if (!sorteoId || typeof sorteoId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta sorteoId.");
  }
  // excluirUids: lista de uids a excluir (re-sorteo = ganadores previos). Se normaliza.
  const excluirUids = Array.isArray(data && data.excluirUids)
    ? data.excluirUids.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
    : [];
  const excluirSet = new Set(excluirUids);

  const sorteoRef = db.collection("sorteos").doc(sorteoId);
  const participantesCol = sorteoRef.collection("participantes");

  // 3) Lee el sorteo (tipo + numGanadores por defecto).
  const sorteoSnap = await sorteoRef.get();
  if (!sorteoSnap.exists) {
    throw new functions.https.HttpsError("not-found", "El sorteo no existe.");
  }
  const sorteo = sorteoSnap.data() || {};
  const esReSorteo = excluirUids.length > 0;
  // IDEMPOTENCIA/SEGURIDAD: en modo CIERRE (sin excluirUids) NO se puede re-sortear
  // un sorteo que ya está cerrado (evita reemplazar silenciosamente los ganadores
  // oficiales por un doble-click). Para añadir más ganadores hay que usar el
  // RE-SORTEO (que envía excluirUids con los ganadores previos).
  if (!esReSorteo && sorteo.estado === "cerrado") {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Este sorteo ya fue cerrado. Usa 'Re-sortear' para elegir ganadores adicionales excluyendo a los actuales.",
    );
  }
  // numGanadores: del param si es entero>0; si no, del sorteo; por defecto 1.
  let numGanadores = Number(data && data.numGanadores);
  if (!Number.isInteger(numGanadores) || numGanadores <= 0) {
    numGanadores = Number(sorteo.numGanadores);
  }
  if (!Number.isInteger(numGanadores) || numGanadores <= 0) {
    numGanadores = 1;
  }

  // 4) Lee TODOS los participantes server-side (paginado).
  const todos = await leerTodosLosParticipantes(participantesCol);

  // 5) FILTRA ELEGIBLES según el tipo de sorteo, quitando los excluirUids.
  //    - "pagado" → solo con ticketsPagados >= 1 (pago confirmado server-side).
  //    - "gratis" → estado === "elegible" (perfil completo).
  const esPagado = sorteo.tipo === "pagado";
  const elegibles = todos.filter((p) => {
    if (excluirSet.has(p.uid)) return false;
    if (esPagado) return Number(p.ticketsPagados) >= 1;
    return p.estado === "elegible";
  });

  if (elegibles.length === 0) {
    throw new functions.https.HttpsError("failed-precondition", "No hay participantes elegibles para sortear.");
  }

  // 6) POOL PONDERADO: peso = max(1, chancesTotal) por participante.
  const pool = elegibles.map((p) => ({
    uid: p.uid,
    nombre: p.nombre || p.correo || "Participante",
    correo: p.correo || null,
    telefono: p.telefono || null,
    peso: Math.max(1, Number(p.chancesTotal) || 0),
  }));

  // Si no hay suficientes elegibles para numGanadores, se eligen los que haya.
  const nEfectivo = Math.min(numGanadores, pool.length);

  // 7) RNG SEGURO Y AUDITABLE: semilla aleatoria + DRBG determinista sembrado.
  const seed = crypto.randomBytes(32).toString("hex");
  const nextIntBelow = crearDrbgSha256(seed);

  // poolHash: sha256 del array ORDENADO por uid de { uid, peso } (evidencia estable).
  const poolOrdenado = pool
    .map((p) => ({ uid: p.uid, peso: p.peso }))
    .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  const poolHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(poolOrdenado))
    .digest("hex");

  // 8) Elige ganadores ponderados SIN reemplazo.
  const elegidos = elegirGanadoresPonderado(pool, nEfectivo, nextIntBelow);
  // Forma de la evidencia de ganadores (con el peso usado en el sorteo).
  const ganadoresEvidencia = elegidos.map((g) => ({
    uid: g.uid,
    nombre: g.nombre,
    correo: g.correo,
    telefono: g.telefono,
    pesoUsado: g.peso,
  }));
  // Forma compacta que se guarda en sorteos/{id}.ganadores (array {uid,nombre}).
  const ganadoresCompactos = elegidos.map((g) => ({ uid: g.uid, nombre: g.nombre }));

  // 9) GUARDA EVIDENCIA + marca ganadores, todo en una transacción con lock t.create.
  const drawRef = sorteoRef.collection("sorteos_realizados").doc(); // drawId nuevo
  const drawId = drawRef.id;

  try {
    await db.runTransaction(async (t) => {
      // Lock de idempotencia: t.create falla si el drawId ya existe (doble escritura).
      t.create(drawRef, {
        seed,
        poolHash,
        totalElegibles: elegibles.length,
        numGanadores: nEfectivo,
        ganadores: ganadoresEvidencia,
        excluirUids,
        decididoPor: adminUid,
        algoritmo: "HMAC/SHA256-DRBG",
        at: FieldValue.serverTimestamp(),
      });

      // Marca cada participante ganador como estado="ganador".
      for (const g of elegidos) {
        t.set(participantesCol.doc(g.uid), { estado: "ganador" }, { merge: true });
      }

      if (esReSorteo) {
        // Re-sorteo: AGREGA a los ganadores existentes sin re-cerrar (ya estaba cerrado).
        t.set(sorteoRef, {
          ganadores: FieldValue.arrayUnion(...ganadoresCompactos),
        }, { merge: true });
      } else {
        // Cierre normal: fija la lista de ganadores y cierra el sorteo.
        t.set(sorteoRef, {
          ganadores: ganadoresCompactos,
          estado: "cerrado",
          cerradoAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      }
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("decidirGanadoresSorteo error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo decidir a los ganadores.");
  }

  return {
    ok: true,
    drawId,
    ganadores: ganadoresEvidencia,
    totalElegibles: elegibles.length,
    seed,
    poolHash, // evidencia: el admin puede mostrar/verificar el hash del pool
  };
});

// ── sumarChanceCompartir({ sorteoId }) ─────────────────────────────────────────
// Callable (autenticado). +1 chance por compartir el sorteo, UNA sola vez por
// participante y por sorteo (flag compartioClaim, sistema de honor). Solo si el
// sorteo tiene chanceExtraCompartir=true y estado="activo". El cliente NUNCA suma
// sus propias chances directamente: esta callable server-side es la única vía.
exports.sumarChanceCompartir = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const sorteoId = data && data.sorteoId;
  if (!sorteoId || typeof sorteoId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta sorteoId.");
  }

  const sorteoRef = db.collection("sorteos").doc(sorteoId);
  const participanteRef = sorteoRef.collection("participantes").doc(uid);

  // Valida el sorteo antes de la transacción (activo + con chance por compartir).
  const sorteoSnap = await sorteoRef.get();
  if (!sorteoSnap.exists) {
    throw new functions.https.HttpsError("not-found", "El sorteo no existe.");
  }
  const sorteo = sorteoSnap.data() || {};
  if (sorteo.chanceExtraCompartir !== true) {
    throw new functions.https.HttpsError("failed-precondition", "Este sorteo no otorga chance por compartir.");
  }
  if (sorteo.estado !== "activo") {
    throw new functions.https.HttpsError("failed-precondition", "El sorteo no está activo.");
  }
  // Fuera de sus fechas (fechaInicio/fechaFin del admin) tampoco acepta nada.
  if (mensajeFueraDeFechas(sorteo)) {
    throw new functions.https.HttpsError("failed-precondition", mensajeFueraDeFechas(sorteo));
  }

  try {
    return await db.runTransaction(async (t) => {
      const pSnap = await t.get(participanteRef);
      if (!pSnap.exists) {
        throw new functions.https.HttpsError("failed-precondition", "Primero participa en el sorteo.");
      }
      const p = pSnap.data() || {};
      // Idempotencia por flag: ya reclamó la chance de compartir → no-op.
      if (p.compartioClaim === true) {
        return { ok: true, yaReclamado: true };
      }
      // +1 a chancesExtra y chancesTotal; marca el flag (1 sola vez por sorteo).
      t.set(participanteRef, {
        chancesExtra: FieldValue.increment(1),
        chancesTotal: FieldValue.increment(1),
        compartioClaim: true,
        compartioAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { ok: true, yaReclamado: false };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("sumarChanceCompartir error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo sumar la chance por compartir.");
  }
});

// ── claimRaffleReferralSecure({ sorteoId, refCode }) ───────────────────────────
// Callable (autenticado). El REFERIDO (uid del token) acredita +1 chance al DUEÑO
// del refCode (KS-...). Solo si el sorteo tiene chanceExtraReferido=true y activo.
// Anti self-referral (el referido no puede ser el dueño del código). LOCK por
// referido: sorteos/{id}/referralClaims/{referidoUid} con t.create → cada referido
// acredita UNA sola vez en este sorteo. Suma +1 al participante dueño del código
// (solo si participa). El cliente NUNCA suma chances directamente.
exports.claimRaffleReferralSecure = functions.https.onCall(async (data, context) => {
  const referidoUid = requireAuth(context);
  const sorteoId = data && data.sorteoId;
  if (!sorteoId || typeof sorteoId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta sorteoId.");
  }
  // Normaliza el refCode igual que el resto de la app (KS-XXXXXX, mayúsculas).
  const refCodeRaw = data && data.refCode;
  const refCode =
    typeof refCodeRaw === "string" && refCodeRaw.trim() ? refCodeRaw.trim().toUpperCase() : null;
  if (!refCode) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el código de referido.");
  }

  const sorteoRef = db.collection("sorteos").doc(sorteoId);

  // 1) Valida el sorteo (activo + con chance por referido).
  const sorteoSnap = await sorteoRef.get();
  if (!sorteoSnap.exists) {
    throw new functions.https.HttpsError("not-found", "El sorteo no existe.");
  }
  const sorteo = sorteoSnap.data() || {};
  if (sorteo.chanceExtraReferido !== true) {
    throw new functions.https.HttpsError("failed-precondition", "Este sorteo no otorga chance por referido.");
  }
  if (sorteo.estado !== "activo") {
    throw new functions.https.HttpsError("failed-precondition", "El sorteo no está activo.");
  }
  // Fuera de sus fechas (fechaInicio/fechaFin del admin) tampoco acepta nada.
  if (mensajeFueraDeFechas(sorteo)) {
    throw new functions.https.HttpsError("failed-precondition", mensajeFueraDeFechas(sorteo));
  }

  // 2) Resuelve el DUEÑO del refCode en portal_clientes_users (referralCode==refCode).
  let dueñoUid = null;
  try {
    const q = await db
      .collection(PORTAL_USERS_COLLECTION)
      .where("referralCode", "==", refCode)
      .limit(1)
      .get();
    if (!q.empty) dueñoUid = q.docs[0].id;
  } catch (e) {
    console.warn("claimRaffleReferralSecure: fallo al resolver el dueño del refCode:", e.message);
  }
  if (!dueñoUid) {
    throw new functions.https.HttpsError("not-found", "El código de referido no existe.");
  }
  // 3) Anti self-referral: el referido no puede ser el dueño del código.
  if (dueñoUid === referidoUid) {
    throw new functions.https.HttpsError("permission-denied", "No puedes usar tu propio código.");
  }

  const dueñoParticipanteRef = sorteoRef.collection("participantes").doc(dueñoUid);
  // LOCK por referido: cada referido acredita UNA sola vez en este sorteo.
  const claimRef = sorteoRef.collection("referralClaims").doc(referidoUid);

  try {
    return await db.runTransaction(async (t) => {
      const [claimSnap, dueñoSnap] = await Promise.all([
        t.get(claimRef),
        t.get(dueñoParticipanteRef),
      ]);
      // Idempotencia estricta: si este referido ya acreditó, no-op (sin doble crédito).
      if (claimSnap.exists) {
        return { ok: true, acreditado: false };
      }
      // El dueño del código debe PARTICIPAR en el sorteo para acreditarle la chance.
      if (!dueñoSnap.exists) {
        throw new functions.https.HttpsError(
          "failed-precondition",
          "El dueño del código aún no participa en este sorteo."
        );
      }
      // Crea el lock (t.create falla si otra ejecución ya lo creó → sin doble crédito).
      t.create(claimRef, {
        referidoUid,
        dueñoUid,
        refCode,
        at: FieldValue.serverTimestamp(),
      });
      // +1 chance al PARTICIPANTE dueño del código.
      t.set(dueñoParticipanteRef, {
        chancesExtra: FieldValue.increment(1),
        chancesTotal: FieldValue.increment(1),
      }, { merge: true });
      return { ok: true, acreditado: true };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("claimRaffleReferralSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo acreditar la chance por referido.");
  }
});

// ── grantRaffleChancesSecure({ sorteoId, correo?/telefono?/dni?, chances }) ─────
// Callable SOLO admin. Ajusta MANUALMENTE las chances de un participante (chances
// puede ser NEGATIVO para corregir). Resuelve el uid igual que asignarTicketsManual
// (participante existente o cuenta en portal_clientes_users; si no, failed-precondition).
// NO toca pagos ni montos. Registra auditoría. Devuelve { ok, uid, chancesTotal }.
exports.grantRaffleChancesSecure = functions.https.onCall(async (data, context) => {
  // 1) Autorización: autenticado + admin.
  requireAuth(context);
  if (!(await callerIsAdmin(context, ["campanas"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede ajustar chances.");
  }
  const adminUid = context.auth.uid;

  // 2) Validaciones de entrada. chances: entero (puede ser negativo), != 0.
  const sorteoId = data && data.sorteoId;
  if (!sorteoId || typeof sorteoId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta sorteoId.");
  }
  const chances = Number(data && data.chances);
  if (!Number.isInteger(chances) || chances === 0) {
    throw new functions.https.HttpsError("invalid-argument", "chances debe ser un entero distinto de 0.");
  }
  const motivo = data && typeof data.motivo === "string" ? data.motivo.trim() : null;

  // Normaliza los identificadores (igual que asignarTicketsManual).
  const correoRaw = data && data.correo;
  const telefonoRaw = data && data.telefono;
  const dniRaw = data && data.dni;
  const correo = correoRaw ? String(correoRaw).trim().toLowerCase() : null;
  const telefono = telefonoRaw ? String(telefonoRaw).replace(/\s+/g, "") : null;
  const dni = dniRaw ? String(dniRaw).replace(/\s+/g, "") : null;
  if (!correo && !telefono && !dni) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Indica al menos correo, teléfono o DNI del participante."
    );
  }

  const sorteoRef = db.collection("sorteos").doc(sorteoId);
  const participantesCol = sorteoRef.collection("participantes");

  // 3) RESOLVER el uid (sin crear cuentas fantasma), igual que asignarTicketsManual.
  let uid = null;
  let perfil = { nombre: null, correo, telefono, dni };

  // (a) Participante EXISTENTE en el sorteo (el id del doc participante es el uid).
  try {
    const consultas = [];
    if (correo) consultas.push(["correo", correo]);
    if (telefono) consultas.push(["telefono", telefono]);
    if (dni) consultas.push(["dni", dni]);
    for (const [campo, valor] of consultas) {
      const snap = await participantesCol.where(campo, "==", valor).limit(1).get();
      if (!snap.empty) {
        const doc = snap.docs[0];
        uid = doc.id;
        const p = doc.data() || {};
        perfil = {
          nombre: p.nombre || perfil.nombre,
          correo: p.correo || correo,
          telefono: p.telefono || telefono,
          dni: p.dni || dni,
        };
        break;
      }
    }
  } catch (e) {
    console.warn("grantRaffleChancesSecure: fallo buscando participante existente:", e.message);
  }

  // (b) Cuenta EXISTENTE en portal_clientes_users (email/phone/dni).
  if (!uid) {
    try {
      const consultas = [];
      if (correo) consultas.push(["email", correo]);
      if (telefono) consultas.push(["phone", telefono]);
      if (dni) consultas.push(["dni", dni]);
      for (const [campo, valor] of consultas) {
        const snap = await db.collection(PORTAL_USERS_COLLECTION).where(campo, "==", valor).limit(1).get();
        if (!snap.empty) {
          const doc = snap.docs[0];
          uid = doc.id;
          const u = doc.data() || {};
          perfil = {
            nombre: (u.displayName && String(u.displayName).trim()) || u.email || perfil.nombre,
            correo: u.email || correo,
            telefono: u.phone || telefono,
            dni: u.dni || dni,
          };
          break;
        }
      }
    } catch (e) {
      console.warn("grantRaffleChancesSecure: fallo buscando cuenta en portal:", e.message);
    }
  }

  // (c) No se resolvió ningún uid: no se crean cuentas fantasma.
  if (!uid) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "No se encontró un usuario con esos datos. Pídele que inicie sesión en WALA primero."
    );
  }

  // 4) Ajuste transaccional de chances + auditoría. clamp chancesTotal >= 0.
  const participanteRef = participantesCol.doc(uid);
  const auditRef = sorteoRef.collection("chancesAjustes").doc();

  try {
    const chancesTotalFinal = await db.runTransaction(async (t) => {
      const pSnap = await t.get(participanteRef);

      if (pSnap.exists) {
        const p = pSnap.data() || {};
        const extraActual = Number(p.chancesExtra) || 0;
        const totalActual = Number(p.chancesTotal) || 0;
        // clamp: ni chancesTotal ni chancesExtra bajan de 0 (mantiene la invariante
        // chancesTotal = base + extra + tickets consistente y evita valores negativos
        // confusos en la tabla de participantes / auditoría).
        const nuevoTotal = Math.max(0, totalActual + chances);
        const nuevoExtra = Math.max(0, extraActual + chances);
        t.set(participanteRef, {
          chancesExtra: nuevoExtra,
          chancesTotal: nuevoTotal,
        }, { merge: true });
        // Auditoría del ajuste.
        t.set(auditRef, {
          uid,
          chances,
          motivo,
          asignadoPor: "admin",
          asignadoPorUid: adminUid,
          chancesTotalAntes: totalActual,
          chancesTotalDespues: nuevoTotal,
          at: FieldValue.serverTimestamp(),
        });
        return nuevoTotal;
      }

      // Participante NUEVO: se CREA con snapshot del perfil. chancesBase=1.
      // El ajuste se aplica sobre chancesExtra; chancesTotal = max(0, 1 + chances).
      const chancesBase = 1;
      const nuevoTotal = Math.max(0, chancesBase + chances);
      t.set(participanteRef, {
        uid,
        nombre: perfil.nombre || perfil.correo || "Participante",
        telefono: perfil.telefono || null,
        correo: perfil.correo || null,
        dni: perfil.dni || null,
        tickets: 0,
        ticketsPagados: 0,
        chancesBase,
        chancesExtra: chances,
        chancesTotal: nuevoTotal,
        origenApp: false,
        estado: "elegible",
        createdAt: FieldValue.serverTimestamp(),
      });
      t.set(auditRef, {
        uid,
        chances,
        motivo,
        asignadoPor: "admin",
        asignadoPorUid: adminUid,
        chancesTotalAntes: 0,
        chancesTotalDespues: nuevoTotal,
        at: FieldValue.serverTimestamp(),
      });
      return nuevoTotal;
    });

    return { ok: true, uid, chancesTotal: chancesTotalFinal };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("grantRaffleChancesSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudieron ajustar las chances.");
  }
});

// ════════════════════════════════════════════════════════════════════════════
// ENLACES ÚTILES (link-in-bio) — registrar clic en un botón (onCall PÚBLICO)
// ────────────────────────────────────────────────────────────────────────────
// SIN autenticación obligatoria: un visitante anónimo puede clickear un enlace.
// Valida que la página y el botón EXISTAN (server-side, contra link_pages), luego:
//   1) incrementa link_pages/{pageId}/clics/{botonId}.count con FieldValue.increment(1)
//      (merge:true → crea el shard si no existía; denormalizado, en la nube).
//   2) escribe un evento link_click en analytics_events con { pageId, botonId, url }
//      + el contexto de sesión que aporte el cliente (sessionId/anonymousId/uid/
//      clientType/countryCode/device). El país/dispositivo también viven en la
//      sesión; aquí se guardan tal cual llegan (retrocompatible: se omiten si faltan).
// Idempotencia NO crítica: cada clic cuenta. Rate-limit suave: se rechaza un
// payload sin pageId/botonId válidos. El cliente NUNCA escribe el contador
// directamente (reglas: subcolección clics con write:false); solo esta CF (admin SDK).
exports.registrarClicEnlace = functions.https.onCall(async (data, context) => {
  const pageId = data && typeof data.pageId === "string" ? data.pageId.trim() : "";
  const botonId = data && typeof data.botonId === "string" ? data.botonId.trim() : "";
  if (!pageId || !botonId) {
    throw new functions.https.HttpsError("invalid-argument", "Faltan pageId/botonId.");
  }

  const pageRef = db.collection("link_pages").doc(pageId);

  // 1) La página debe existir y el botón (o la red) debe pertenecer a ella
  //    (evita inflar contadores de páginas/botones inexistentes desde clientes
  //    maliciosos). Las redes también se cuentan: sus ids (red_…) no chocan
  //    con los de los botones (btn_…).
  const pageSnap = await pageRef.get();
  if (!pageSnap.exists) {
    throw new functions.https.HttpsError("not-found", "La página de enlaces no existe.");
  }
  const page = pageSnap.data() || {};
  const botones = Array.isArray(page.botones) ? page.botones : [];
  const redes = Array.isArray(page.redes) ? page.redes : [];
  const enBotones = botones.find((b) => b && b.id === botonId);
  const boton = enBotones || redes.find((r) => r && r.id === botonId);
  if (!boton) {
    throw new functions.https.HttpsError("not-found", "El botón no existe en esta página.");
  }
  const tipoItem = enBotones ? "boton" : "red";
  // La URL de confianza es la del modelo server-side, no la que envíe el cliente.
  const url = boton.url || (data && typeof data.url === "string" ? data.url : null) || null;

  // 2) Contexto de sesión que aporta el cliente (visitante anónimo: no hay token).
  //    Se usa el uid del token SI existe (usuario logueado); si no, el que venga
  //    en el payload (puede ser null). Nada de esto es de confianza para saldos:
  //    solo es metadata de analítica.
  const uidToken = context && context.auth ? context.auth.uid : null;
  const ctx = {
    sessionId: data && typeof data.sessionId === "string" ? data.sessionId : null,
    anonymousId: data && typeof data.anonymousId === "string" ? data.anonymousId : null,
    uid: uidToken || (data && typeof data.uid === "string" ? data.uid : null),
    clientType: data && (data.clientType === "APP" || data.clientType === "WEB") ? data.clientType : "WEB",
    countryCode: data && typeof data.countryCode === "string" ? data.countryCode : null,
    device: data && typeof data.device === "string" ? data.device : null,
  };

  try {
    // 1) Incremento denormalizado del contador del botón (en la nube).
    const clicRef = pageRef.collection("clics").doc(botonId);
    await clicRef.set({ count: FieldValue.increment(1) }, { merge: true });

    // 2) Evento link_click en analytics_events (mismo shape que el tracker del
    //    cliente para que el dashboard lo consuma sin cambios). fire-and-forget:
    //    si falla el evento, el contador ya quedó incrementado (no se revierte).
    try {
      await db.collection("analytics_events").add({
        type: "link_click",
        path: `/l/${page.slug || ""}`,
        pageId,
        botonId,
        url,
        uid: ctx.uid,
        anonymousId: ctx.anonymousId,
        sessionId: ctx.sessionId,
        clientType: ctx.clientType,
        countryCode: ctx.countryCode,
        device: ctx.device,
        clientTsMs: Date.now(),
        serverTs: FieldValue.serverTimestamp(),
        tipoItem,
        eventData: { pageId, botonId, url, tipoItem },
      });
    } catch (evErr) {
      // El evento de analítica jamás debe romper el conteo del clic.
      console.error("registrarClicEnlace: fallo al escribir evento link_click:", evErr);
    }

    return { ok: true };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("registrarClicEnlace error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo registrar el clic.");
  }
});

// ════════════════════════════════════════════════════════════════════════════
// ENLACES ÚTILES (link-in-bio) — registrar VISITA de la página (onCall PÚBLICO)
// ────────────────────────────────────────────────────────────────────────────
// SIN autenticación obligatoria: un visitante anónimo llega desde un live y abre
// /l/{slug}. Valida que la página EXISTA (server-side, contra link_pages), luego:
//   1) incrementa el contador denormalizado link_pages/{pageId}.visitas con
//      FieldValue.increment(1) (merge:true; en la nube, NUNCA localStorage).
//   2) escribe UN único evento link_page_view en analytics_events con el contexto
//      de sesión que aporte el cliente (sessionId/anonymousId/uid/clientType/
//      countryCode/device). Este es el ÚNICO escritor del evento de vista: el
//      cliente ya NO lo escribe (evita el doble conteo).
// El fallo del evento NO revierte el contador (fire-and-forget interno).
exports.registrarVisitaEnlace = functions.https.onCall(async (data, context) => {
  const pageId = data && typeof data.pageId === "string" ? data.pageId.trim() : "";
  if (!pageId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta pageId.");
  }

  const pageRef = db.collection("link_pages").doc(pageId);
  const pageSnap = await pageRef.get();
  if (!pageSnap.exists) {
    throw new functions.https.HttpsError("not-found", "La página de enlaces no existe.");
  }
  const page = pageSnap.data() || {};

  const uidToken = context && context.auth ? context.auth.uid : null;
  const ctx = {
    sessionId: data && typeof data.sessionId === "string" ? data.sessionId : null,
    anonymousId: data && typeof data.anonymousId === "string" ? data.anonymousId : null,
    uid: uidToken || (data && typeof data.uid === "string" ? data.uid : null),
    clientType: data && (data.clientType === "APP" || data.clientType === "WEB") ? data.clientType : "WEB",
    countryCode: data && typeof data.countryCode === "string" ? data.countryCode : null,
    device: data && typeof data.device === "string" ? data.device : null,
  };

  try {
    // 1) Incremento denormalizado del contador de visitas (en la nube).
    await pageRef.set({ visitas: FieldValue.increment(1) }, { merge: true });

    // 2) Evento link_page_view (único escritor; el cliente ya no lo emite).
    try {
      await db.collection("analytics_events").add({
        type: "link_page_view",
        path: `/l/${page.slug || ""}`,
        pageId,
        uid: ctx.uid,
        anonymousId: ctx.anonymousId,
        sessionId: ctx.sessionId,
        clientType: ctx.clientType,
        countryCode: ctx.countryCode,
        device: ctx.device,
        clientTsMs: Date.now(),
        serverTs: FieldValue.serverTimestamp(),
        eventData: { pageId, slug: page.slug || null },
      });
    } catch (evErr) {
      console.error("registrarVisitaEnlace: fallo al escribir evento link_page_view:", evErr);
    }

    return { ok: true };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("registrarVisitaEnlace error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo registrar la visita.");
  }
});


// ════════════════════════════════════════════════════════════════════════════
// MÓDULO "SORTEO POR SUSCRIPCIÓN" (estilo "No Hay Sin Suerte") — 100% ADITIVO
// ════════════════════════════════════════════════════════════════════════════
// La gente se SUSCRIBE (plan mensual/trimestral/semestral/anual con AUTO-DÉBITO
// de tarjeta) y por eso participa en sorteos: más meses de plan = más chances.
// SOLO suscriptores con pago vigente pueden ganar; el azar es 100% justo por
// ticket (mismo motor auditable que decidirGanadoresSorteo: crearDrbgSha256 +
// elegirGanadoresPonderado + semilla crypto + poolHash).
//
// REGLAS DURAS QUE RESPETA ESTE BLOQUE:
//  - NO modifica processCulqiPayment/culqiWebhook/createPaypalOrderSecure/
//    capturePaypalOrderSecure/createPaypalTicketSorteoSecure/capturePaypalTicketSorteoSecure
//    ni sus locks (culqiCharges/culqiWebhookEvents/pedidos_web.paypalCaptureId).
//  - MONTO server-side SIEMPRE: sale del doc del plan (plan.precioCentimos para
//    Culqi/PEN, plan.precioUsd para PayPal), NUNCA del cliente.
//  - Idempotencia con locks NUEVOS por t.create: suscripcionCharges/{subId}__{periodo}.
//  - Pocas lecturas: contadores denormalizados + shards (10). El cron solo toca
//    suscripciones cuyo proximoCobro <= hoy (collectionGroup acotado por índice).
//
// Colección raíz: sorteos_suscripcion/{campaignId}. Ver el CONTRATO al final.

// Número de shards del contador de suscriptores (DEBE coincidir con el front:
// suscripcionSorteos.js SUSCRIPCION_SHARDS). Docs con id "0".."9".
const SUSCRIPCION_SHARDS = 10;
// Tope por lote del cron de cobro (páginas acotadas; no escanea toda la colección).
const SUSCRIPCION_COBRO_LOTE = 100;
// Tope de suscriptores elegibles que se leen para el sorteo (paginado).
const SUSCRIPCION_ELEGIBLES_PAGE_SIZE = 300;

// ── Helpers internos del módulo (comentarios en español) ──────────────────────

// Deriva la fecha "periodo" (string YYYY-MM-DD en zona Lima) de un instante dado.
// Se usa como parte de la clave de idempotencia suscripcionCharges/{subId}__{periodo}
// y como campo `periodo` del recibo. Reutiliza el patrón de limaTodayStr.
function suscripcionPeriodoStr(fecha) {
  const d = fecha instanceof Date ? fecha : new Date();
  // en-CA da formato YYYY-MM-DD; timeZone America/Lima homogeneiza con el resto del proyecto.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Lima",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

// Suma `meses` calendario a un instante (para vigenciaHasta / proximoCobro).
// Usa UTC para evitar saltos por DST; los cobros se agendan por fecha, no por hora exacta.
function sumarMeses(desde, meses) {
  const base = desde instanceof Date ? new Date(desde.getTime()) : new Date();
  const d = new Date(base.getTime());
  const diaOriginal = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + (Number(meses) || 0));
  // Si el mes destino tiene menos días (p. ej. 31 ene + 1 mes), setUTCMonth desborda:
  // se corrige al último día del mes destino.
  if (d.getUTCDate() < diaOriginal) d.setUTCDate(0);
  return d;
}

// Normaliza y valida los datos mínimos del suscriptor. Lanza HttpsError si falta
// nombre o correo. Devuelve un objeto con SOLO los campos del contrato del suscriptor.
function normalizarDatosSuscriptor(datos) {
  const d = datos && typeof datos === "object" ? datos : {};
  const nombres = d.nombres ? String(d.nombres).trim() : "";
  const apellidos = d.apellidos ? String(d.apellidos).trim() : "";
  const nombre = (d.nombre ? String(d.nombre).trim() : "") || `${nombres} ${apellidos}`.trim();
  const correo = d.correo ? String(d.correo).trim().toLowerCase() : "";
  if (!nombre) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el nombre del suscriptor.");
  }
  if (!correo || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(correo)) {
    throw new functions.https.HttpsError("invalid-argument", "Falta un correo válido del suscriptor.");
  }
  return {
    nombre,
    nombres: nombres || null,
    apellidos: apellidos || null,
    correo,
    telefono: d.telefono ? String(d.telefono).replace(/\s+/g, "") : null,
    dni: d.dni ? String(d.dni).replace(/\s+/g, "") : null,
    tipoDocumento: d.tipoDocumento ? String(d.tipoDocumento).trim() : null,
    fechaNacimiento: d.fechaNacimiento ? String(d.fechaNacimiento).trim() : null,
    pais: d.pais ? String(d.pais).trim() : null,
  };
}

// Lee la campaña + el plan por id, devolviendo el plan tal cual está en el doc
// (con el MONTO autoritativo). Lanza HttpsError si no existen o no está activa.
async function leerCampanaYPlan(campaignId, planId) {
  if (!campaignId || typeof campaignId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta campaignId.");
  }
  if (!planId || typeof planId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta planId.");
  }
  const campRef = db.collection("sorteos_suscripcion").doc(campaignId);
  const campSnap = await campRef.get();
  if (!campSnap.exists) {
    throw new functions.https.HttpsError("not-found", "La campaña de sorteo no existe.");
  }
  const campana = campSnap.data() || {};
  if (campana.estado === "cerrado") {
    throw new functions.https.HttpsError("failed-precondition", "La campaña está cerrada.");
  }
  const planes = Array.isArray(campana.planes) ? campana.planes : [];
  const plan = planes.find((p) => p && p.id === planId);
  if (!plan) {
    throw new functions.https.HttpsError("not-found", "El plan no existe en esta campaña.");
  }
  // Normaliza meses/chances con defaults del contrato (chancesPorCiclo default = meses).
  const meses = Number.isInteger(Number(plan.meses)) && Number(plan.meses) > 0 ? Number(plan.meses) : 1;
  const chancesPorCiclo =
    Number.isInteger(Number(plan.chancesPorCiclo)) && Number(plan.chancesPorCiclo) > 0
      ? Number(plan.chancesPorCiclo)
      : meses;
  return { campRef, campana, plan, meses, chancesPorCiclo };
}

// Incrementa un shard aleatorio del contador de suscriptores (solo suscriptor NUEVO).
// Recibe la transacción para escribir atómicamente con el upsert del suscriptor.
function incrementarContadorSuscriptores(t, campRef) {
  const shardIndex = Math.floor(Math.random() * SUSCRIPCION_SHARDS);
  const shardRef = campRef.collection("contador").doc(String(shardIndex));
  t.set(shardRef, { count: FieldValue.increment(1) }, { merge: true });
  t.set(campRef, { contadorSuscriptores: FieldValue.increment(1) }, { merge: true });
}

// ── crearSuscripcionCulqi ─────────────────────────────────────────────────────
// onCall (requireAuth). Crea Customer + Card en Culqi, cobra el 1er periodo con el
// MONTO del plan (server-side, PEN), y hace UPSERT del suscriptor + recibo. Idempotente
// por lock NUEVO suscripcionCharges/{uid}_{campaignId}__{periodo0} (t.create).
// params: { campaignId, planId, tokenId, datos:{nombre,nombres,apellidos,correo,...}, origenApp }
// return: { ok, estado, vigenciaHasta(ISO), subId, chargeId }
exports.crearSuscripcionCulqi = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const campaignId = data && data.campaignId;
  const planId = data && data.planId;
  const tokenId = data && data.tokenId;
  if (!tokenId || typeof tokenId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta el token de la tarjeta (tokenId).");
  }

  // Datos mínimos + campaña/plan (MONTO autoritativo = plan.precioCentimos).
  const perfil = normalizarDatosSuscriptor(data && data.datos);
  const { campRef, plan, meses, chancesPorCiclo } = await leerCampanaYPlan(campaignId, planId);
  const montoCentimos = Number(plan.precioCentimos);
  if (!Number.isInteger(montoCentimos) || montoCentimos <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "El plan no tiene precioCentimos válido (PEN).");
  }

  const secretKey = process.env.CULQI_SECRET_KEY;
  if (!secretKey) {
    console.error("crearSuscripcionCulqi: CULQI_SECRET_KEY no configurada.");
    throw new functions.https.HttpsError("failed-precondition", "Pago no disponible temporalmente.");
  }

  const subId = `${uid}_${campaignId}`;
  const periodo = suscripcionPeriodoStr(new Date());
  const subRef = campRef.collection("suscriptores").doc(uid);
  const lockRef = db.collection("suscripcionCharges").doc(`${subId}__${periodo}`);

  // ── LOCK de idempotencia (NUEVO, no reutiliza los locks de pago existentes) ──
  // Reserva suscripcionCharges/{subId}__{periodo} ANTES de cobrar. Si ya existe:
  // no re-cobra (mismo comportamiento defensivo que processCulqiPayment).
  let lockAcquired = false;
  try {
    const prev = await db.runTransaction(async (t) => {
      const snap = await t.get(lockRef);
      if (snap.exists) return snap.data() || {};
      t.create(lockRef, {
        subId,
        campaignId,
        uid,
        planId,
        periodo,
        metodoPago: "culqi",
        status: "processing",
        amount: montoCentimos,
        currency: "PEN",
        createdAt: FieldValue.serverTimestamp(),
      });
      return null;
    });
    if (prev) {
      if (prev.status === "succeeded") {
        // Ya se cobró este periodo: devuelve el estado vigente (idempotente).
        const s = await subRef.get();
        const sd = s.exists ? s.data() : {};
        return {
          ok: true,
          estado: sd.estado || "activo",
          vigenciaHasta: sd.vigenciaHasta && sd.vigenciaHasta.toDate ? sd.vigenciaHasta.toDate().toISOString() : null,
          subId,
          idempotent: true,
        };
      }
      if (prev.status === "processing") {
        throw new functions.https.HttpsError("already-exists", "Tu suscripción ya se está procesando. Espera unos segundos.");
      }
      // status "failed": el token es de un solo uso; hay que reintentar con uno nuevo.
      throw new functions.https.HttpsError("failed-precondition", "El cobro anterior falló. Vuelve a iniciar el pago.");
    }
    lockAcquired = true;
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.warn("crearSuscripcionCulqi: no se pudo adquirir el lock, se procede sin él:", e.message);
  }

  // Marca el lock como fallido (best-effort) para no re-llamar a Culqi con el mismo token.
  const marcarLockFallido = async (motivo) => {
    if (!lockAcquired) return;
    try {
      await lockRef.set({ status: "failed", error: motivo, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    } catch (e) {
      console.warn("crearSuscripcionCulqi: no se pudo marcar el lock como failed:", e.message);
    }
  };

  try {
    // 1) Customer en Culqi (guarda la relación para futuros cobros del cron).
    const custResp = await fetch("https://api.culqi.com/v2/customers", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${secretKey}` },
      body: JSON.stringify({
        first_name: (perfil.nombres || perfil.nombre || "Suscriptor").slice(0, 50),
        last_name: (perfil.apellidos || perfil.nombre || "WALA").slice(0, 50),
        email: perfil.correo,
        address: "Lima",
        address_city: "Lima",
        country_code: "PE",
        phone_number: perfil.telefono || "999999999",
      }),
    });
    const custJson = await custResp.json().catch(() => ({}));
    if (!custResp.ok || !custJson.id) {
      console.error("crearSuscripcionCulqi: Culqi rechazó el customer:", custResp.status, custJson);
      await marcarLockFallido(custJson.user_message || "rechazo customer Culqi");
      throw new functions.https.HttpsError("internal", custJson.user_message || "No se pudo crear el cliente en Culqi.");
    }
    const culqiCustomerId = custJson.id;

    // 2) Card en Culqi (customer_id + token_id de un solo uso).
    const cardResp = await fetch("https://api.culqi.com/v2/cards", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${secretKey}` },
      body: JSON.stringify({ customer_id: culqiCustomerId, token_id: tokenId }),
    });
    const cardJson = await cardResp.json().catch(() => ({}));
    if (!cardResp.ok || !cardJson.id) {
      console.error("crearSuscripcionCulqi: Culqi rechazó la tarjeta:", cardResp.status, cardJson);
      await marcarLockFallido(cardJson.user_message || "rechazo card Culqi");
      throw new functions.https.HttpsError("internal", cardJson.user_message || "No se pudo guardar la tarjeta en Culqi.");
    }
    const culqiCardId = cardJson.id;

    // 3) Cobro del 1er periodo con source_id=cardId, monto autoritativo del plan.
    const chargeResp = await fetch("https://api.culqi.com/v2/charges", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${secretKey}` },
      body: JSON.stringify({
        amount: montoCentimos,
        currency_code: "PEN",
        email: perfil.correo,
        source_id: culqiCardId,
        description: `Suscripción sorteo #${campaignId} (${plan.nombre || planId})`,
        metadata: { tipo: "suscripcion", campaignId, uid, planId, periodo },
      }),
    });
    const chargeJson = await chargeResp.json().catch(() => ({}));
    if (!chargeResp.ok || !chargeJson.id) {
      console.error("crearSuscripcionCulqi: Culqi rechazó el cobro:", chargeResp.status, chargeJson);
      await marcarLockFallido(chargeJson.user_message || "rechazo charge Culqi");
      throw new functions.https.HttpsError("internal", chargeJson.user_message || "No se pudo cobrar la suscripción.");
    }
    const chargeId = chargeJson.id;

    // 4) UPSERT del suscriptor + recibo (+ shard SOLO si es nuevo), en transacción.
    const ahora = new Date();
    const vigenciaHasta = sumarMeses(ahora, meses);
    const reciboRef = subRef.collection("recibos").doc(chargeId);
    await db.runTransaction(async (t) => {
      const sSnap = await t.get(subRef);
      const esNuevo = !sSnap.exists;
      const chancesTotal = chancesPorCiclo + (esNuevo ? 0 : Number((sSnap.data() || {}).chancesExtra) || 0);
      t.set(subRef, {
        uid,
        ...perfil,
        planId,
        intervalo: plan.intervalo || null,
        meses,
        // Lo que autorizó ("Autorizo el cobro automático de S/ X"): las
        // renovaciones cobran esto aunque el admin cambie el precio del plan.
        precioCentimos: montoCentimos,
        chancesPorCiclo,
        chancesExtra: esNuevo ? 0 : FieldValue.increment(0),
        chancesTotal,
        estado: "activo",
        metodoPago: "culqi",
        vigenciaHasta: admin.firestore.Timestamp.fromDate(vigenciaHasta),
        proximoCobro: admin.firestore.Timestamp.fromDate(vigenciaHasta),
        intentosFallidos: 0,
        culqiCustomerId,
        culqiCardId,
        paypalSubscriptionId: null,
        updatedAt: FieldValue.serverTimestamp(),
        ...(esNuevo ? { createdAt: FieldValue.serverTimestamp() } : {}),
      }, { merge: true });
      t.set(reciboRef, {
        periodo,
        montoCentimos,
        moneda: "PEN",
        metodoPago: "culqi",
        pagoId: chargeId,
        fecha: FieldValue.serverTimestamp(),
      });
      if (esNuevo) incrementarContadorSuscriptores(t, campRef);
    });

    // 5) Marca el lock como cobrado (sirve reintentos idempotentes).
    if (lockAcquired) {
      try {
        await lockRef.set({ status: "succeeded", chargeId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      } catch (e) {
        console.warn("crearSuscripcionCulqi: no se pudo marcar el lock como succeeded:", e.message);
      }
    }

    return { ok: true, estado: "activo", vigenciaHasta: vigenciaHasta.toISOString(), subId, chargeId };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("crearSuscripcionCulqi error:", e);
    await marcarLockFallido(e.message || "error interno");
    throw new functions.https.HttpsError("internal", "No se pudo crear la suscripción.");
  }
});

// ── cobrarSuscripcionesCulqi ──────────────────────────────────────────────────
// onSchedule diario (molde updateFxRate). collectionGroup("suscriptores") acotado
// por índice (estado ASC, proximoCobro ASC): solo toca los que vencen hoy o antes.
// Filtra metodoPago=="culqi" en memoria. Best-effort: NUNCA lanza; loguea.
// Idempotente por lock suscripcionCharges/{subId}__{periodoActual}.
exports.cobrarSuscripcionesCulqi = onSchedule(
  {
    schedule: "0 9 * * *", // diario 09:00
    timeZone: "America/Lima",
    retryCount: 2,
  },
  async (event) => {
    const secretKey = process.env.CULQI_SECRET_KEY;
    if (!secretKey) {
      console.error("cobrarSuscripcionesCulqi: CULQI_SECRET_KEY no configurada; no se cobra.");
      return;
    }
    const ahora = new Date();
    const ahoraTs = admin.firestore.Timestamp.fromDate(ahora);

    // Query acotada por índice compuesto collectionGroup (estado, proximoCobro).
    let procesados = 0;
    let cursor = null;
    // Se pagina por lotes para no cargar todo en memoria.
    for (let pagina = 0; pagina < 50; pagina += 1) {
      let q = db.collectionGroup("suscriptores")
        .where("estado", "==", "activo")
        .where("proximoCobro", "<=", ahoraTs)
        .orderBy("proximoCobro", "asc")
        .limit(SUSCRIPCION_COBRO_LOTE);
      if (cursor) q = q.startAfter(cursor);
      let snap;
      try {
        snap = await q.get();
      } catch (e) {
        console.error("cobrarSuscripcionesCulqi: fallo la query acotada (¿falta el índice?):", e.message);
        return;
      }
      if (snap.empty) break;
      cursor = snap.docs[snap.docs.length - 1];

      for (const doc of snap.docs) {
        const sub = doc.data() || {};
        if (sub.metodoPago !== "culqi") continue; // los de PayPal los cobra PayPal
        const subRef = doc.ref;
        const campRef = subRef.parent.parent; // sorteos_suscripcion/{campaignId}
        const uid = sub.uid || doc.id;
        const subId = `${uid}_${campRef.id}`;
        const periodo = suscripcionPeriodoStr(ahora);
        const lockRef = db.collection("suscripcionCharges").doc(`${subId}__${periodo}`);

        // Lock por periodo: si ya se cobró (o se está cobrando) este periodo, se salta.
        let lockAcquired = false;
        try {
          const prev = await db.runTransaction(async (t) => {
            const ls = await t.get(lockRef);
            if (ls.exists) return ls.data() || {};
            t.create(lockRef, {
              subId, campaignId: campRef.id, uid, planId: sub.planId || null, periodo,
              metodoPago: "culqi", status: "processing", amount: null, currency: "PEN",
              origen: "cron", createdAt: FieldValue.serverTimestamp(),
            });
            return null;
          });
          if (prev) continue; // ya procesado/en proceso este periodo
          lockAcquired = true;
        } catch (e) {
          console.warn(`cobrarSuscripcionesCulqi: lock falló para ${subId}, se salta:`, e.message);
          continue;
        }

        try {
          // MONTO: lo que autorizó el suscriptor (sub.precioCentimos), no el precio
          // de hoy del plan: un cambio de precio en el admin es solo para los
          // nuevos. Los de antes de guardarlo: el último recibo; si no hay, el plan.
          // Así un plan borrado tampoco deja sin cobrar a sus suscriptores.
          const campSnap = await campRef.get();
          const campana = campSnap.exists ? campSnap.data() : {};
          const planes = Array.isArray(campana.planes) ? campana.planes : [];
          const plan = planes.find((p) => p && p.id === sub.planId) || {};
          let montoCentimos = Number(sub.precioCentimos);
          if (!Number.isInteger(montoCentimos) || montoCentimos <= 0) {
            // eslint-disable-next-line no-await-in-loop
            const ultimo = await subRef.collection("recibos").orderBy("fecha", "desc").limit(1).get().catch(() => null);
            const delRecibo = ultimo && !ultimo.empty ? Number(ultimo.docs[0].data().montoCentimos) : NaN;
            montoCentimos = Number.isInteger(delRecibo) && delRecibo > 0 ? delRecibo : Number(plan.precioCentimos);
          }
          const meses = Number.isInteger(Number(sub.meses)) && Number(sub.meses) > 0
            ? Number(sub.meses)
            : (Number.isInteger(Number(plan.meses)) && Number(plan.meses) > 0 ? Number(plan.meses) : 1);
          if (!Number.isInteger(montoCentimos) || montoCentimos <= 0 || !sub.culqiCardId) {
            await lockRef.set({ status: "failed", error: "plan/card inválido", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            continue;
          }

          const chargeResp = await fetch("https://api.culqi.com/v2/charges", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${secretKey}` },
            body: JSON.stringify({
              amount: montoCentimos,
              currency_code: "PEN",
              email: sub.correo || "sin-correo@wala.pe",
              source_id: sub.culqiCardId,
              description: `Renovación suscripción #${campRef.id} (${plan.nombre || sub.planId})`,
              metadata: { tipo: "suscripcion", campaignId: campRef.id, uid, planId: sub.planId, periodo },
            }),
          });
          const chargeJson = await chargeResp.json().catch(() => ({}));

          if (chargeResp.ok && chargeJson.id) {
            // El DINERO ya se cobró: registra el chargeId en el lock ANTES de acreditar,
            // para no perder el hecho del cobro si la escritura de vigencia fallara.
            try {
              await lockRef.set({ status: "charged", chargeId: chargeJson.id, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            } catch (_e) { /* noop: el charge ya está hecho */ }

            const nuevaVigencia = sumarMeses(ahora, meses);
            const reciboRef = subRef.collection("recibos").doc(chargeJson.id);
            // Acreditación con reintentos: extiende vigencia+proximoCobro, resetea intentos,
            // escribe recibo. Es idempotente (recibo con id=chargeId, set merge).
            let acreditado = false;
            for (let intento = 0; intento < 3 && !acreditado; intento += 1) {
              try {
                // eslint-disable-next-line no-await-in-loop
                await db.runTransaction(async (t) => {
                  t.set(subRef, {
                    estado: "activo",
                    vigenciaHasta: admin.firestore.Timestamp.fromDate(nuevaVigencia),
                    proximoCobro: admin.firestore.Timestamp.fromDate(nuevaVigencia),
                    intentosFallidos: 0,
                    // Queda guardado lo que se le cobra (los de antes no lo tenían).
                    precioCentimos: montoCentimos,
                    updatedAt: FieldValue.serverTimestamp(),
                  }, { merge: true });
                  t.set(reciboRef, {
                    periodo, montoCentimos, moneda: "PEN", metodoPago: "culqi",
                    pagoId: chargeJson.id, fecha: FieldValue.serverTimestamp(),
                  }, { merge: true });
                });
                acreditado = true;
              } catch (e2) {
                console.error(`cobrarSuscripcionesCulqi: reintento ${intento + 1} de acreditación falló para ${subId}:`, e2.message);
              }
            }
            if (acreditado) {
              await lockRef.set({ status: "succeeded", chargeId: chargeJson.id, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
              procesados += 1;
            } else {
              // COBRADO PERO NO ACREDITADO (rarísimo): reconciliación manual. NUNCA marcar
              // vencido a alguien que YA pagó; el lock queda "charged" con el chargeId.
              console.error(`RECONCILIAR: cobro Culqi OK (charge ${chargeJson.id}) pero no se pudo acreditar vigencia a ${subId}.`);
            }
            continue; // no caer al catch genérico tras un cobro exitoso
          } else {
            // Fallo: +1 intento; si supera 3 → vencido. Empuja proximoCobro +1 día
            // para reintentar mañana sin re-cobrar hoy (el lock del periodo lo evita).
            console.warn(`cobrarSuscripcionesCulqi: cobro rechazado para ${subId}:`, chargeJson.user_message || chargeResp.status);
            const nuevosIntentos = (Number(sub.intentosFallidos) || 0) + 1;
            const reintentoTs = admin.firestore.Timestamp.fromDate(new Date(ahora.getTime() + 24 * 60 * 60 * 1000));
            await subRef.set({
              intentosFallidos: nuevosIntentos,
              ...(nuevosIntentos > 3 ? { estado: "vencido" } : { proximoCobro: reintentoTs }),
              updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true });
            await lockRef.set({ status: "failed", error: chargeJson.user_message || "rechazo Culqi", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          }
        } catch (e) {
          // Best-effort: nunca lanza. Deja el lock en processing para no re-cobrar hoy.
          console.error(`cobrarSuscripcionesCulqi: error cobrando ${subId}:`, e.message);
          if (lockAcquired) {
            try { await lockRef.set({ status: "failed", error: e.message || "error", updatedAt: FieldValue.serverTimestamp() }, { merge: true }); } catch (_e) { /* noop */ }
          }
        }
      }

      if (snap.size < SUSCRIPCION_COBRO_LOTE) break;
    }
    console.log(`cobrarSuscripcionesCulqi: cobros procesados=${procesados}`);
  }
);

// ── PayPal (suscripciones recurrentes) — Product + Plan + Subscription ─────────
// Asegura un Product y un Plan de facturación en PayPal para (campaign, plan) y
// cachea el paypalPlanId en paypalPlanes/{campaignId__planId} (pocas lecturas).
async function asegurarPaypalPlan(campaignId, campana, plan, meses) {
  const cacheRef = db.collection("paypalPlanes").doc(`${campaignId}__${plan.id}`);
  const cacheSnap = await cacheRef.get();
  const precioUsd = Number(plan.precioUsd);
  // Un plan de PayPal tiene su precio y su intervalo fijos. Si el admin cambió
  // alguno, se crea otro plan para los NUEVOS suscriptores; los de antes siguen
  // en el suyo (pagan lo que aceptaron). Antes se reusaba siempre el primero.
  const cache = cacheSnap.exists ? cacheSnap.data() || {} : {};
  if (cache.paypalPlanId && Number(cache.precioUsd) === precioUsd && Number(cache.meses) === Number(meses)) {
    return cache.paypalPlanId;
  }
  if (!Number.isFinite(precioUsd) || precioUsd <= 0) {
    throw new functions.https.HttpsError("failed-precondition", "El plan no tiene precioUsd válido (PayPal).");
  }
  const accessToken = await getPaypalAccessToken();

  // 1) Product (idempotente por PayPal-Request-Id estable por campaña/plan).
  const prodResp = await fetch(`${paypalApiBase()}/v1/catalogs/products`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": `prod_${campaignId}_${plan.id}`,
    },
    body: JSON.stringify({
      name: `Suscripción ${campana.titulo || campaignId} - ${plan.nombre || plan.id}`,
      type: "SERVICE",
      category: "MEMBERSHIP_CLUBS_AND_ORGANIZATIONS",
    }),
  });
  const prodJson = await prodResp.json().catch(() => ({}));
  if (!prodResp.ok || !prodJson.id) {
    console.error("asegurarPaypalPlan: PayPal rechazó el product:", prodResp.status, prodJson);
    throw new functions.https.HttpsError("internal", "No se pudo crear el producto en PayPal.");
  }
  const productId = prodJson.id;

  // 2) Billing Plan (intervalo por meses; USD; ciclos infinitos = total_cycles 0).
  const planResp = await fetch(`${paypalApiBase()}/v1/billing/plans`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      // Con el precio y los meses: el mismo id devolvería el plan de antes.
      "PayPal-Request-Id": `plan_${campaignId}_${plan.id}_${precioUsd.toFixed(2)}_${meses}`,
    },
    body: JSON.stringify({
      product_id: productId,
      name: `${campana.titulo || campaignId} - ${plan.nombre || plan.id}`,
      status: "ACTIVE",
      billing_cycles: [
        {
          frequency: { interval_unit: "MONTH", interval_count: meses },
          tenure_type: "REGULAR",
          sequence: 1,
          total_cycles: 0, // recurrente indefinido hasta cancelar
          pricing_scheme: { fixed_price: { value: precioUsd.toFixed(2), currency_code: "USD" } },
        },
      ],
      payment_preferences: {
        auto_bill_outstanding: true,
        setup_fee_failure_action: "CONTINUE",
        payment_failure_threshold: 3,
      },
    }),
  });
  const planJson = await planResp.json().catch(() => ({}));
  if (!planResp.ok || !planJson.id) {
    console.error("asegurarPaypalPlan: PayPal rechazó el plan:", planResp.status, planJson);
    throw new functions.https.HttpsError("internal", "No se pudo crear el plan en PayPal.");
  }
  const paypalPlanId = planJson.id;
  await cacheRef.set({
    campaignId, planId: plan.id, productId, paypalPlanId,
    precioUsd, meses, createdAt: FieldValue.serverTimestamp(),
    // Los planes de PayPal de antes (sus suscriptores siguen ahí).
    ...(cache.paypalPlanId && cache.paypalPlanId !== paypalPlanId && {
      anteriores: FieldValue.arrayUnion({ paypalPlanId: cache.paypalPlanId, precioUsd: Number(cache.precioUsd) || null, meses: Number(cache.meses) || null }),
    }),
  }, { merge: true });
  return paypalPlanId;
}

// ── crearSuscripcionPaypal ────────────────────────────────────────────────────
// onCall (requireAuth). Asegura Product+Plan de PayPal y crea una Subscription
// (intent recurring). Devuelve el subscriptionId + approveUrl para redirigir.
// params: { campaignId, planId, datos } → return: { ok, subscriptionId, approveUrl }
exports.crearSuscripcionPaypal = functions.https.onCall(async (data, context) => {
  requireAuth(context);
  const campaignId = data && data.campaignId;
  const planId = data && data.planId;
  const perfil = normalizarDatosSuscriptor(data && data.datos);
  const { campana, plan, meses } = await leerCampanaYPlan(campaignId, planId);

  const paypalPlanId = await asegurarPaypalPlan(campaignId, campana, plan, meses);
  const accessToken = await getPaypalAccessToken();

  const subResp = await fetch(`${paypalApiBase()}/v1/billing/subscriptions`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      plan_id: paypalPlanId,
      // custom_id liga la subscription a (campaign, plan, uid) para el webhook.
      custom_id: `${campaignId}|${planId}|${context.auth.uid}`,
      subscriber: {
        name: { given_name: (perfil.nombres || perfil.nombre || "Suscriptor").slice(0, 140), surname: (perfil.apellidos || "WALA").slice(0, 140) },
        email_address: perfil.correo,
      },
      application_context: {
        brand_name: campana.titulo || "WALA",
        shipping_preference: "NO_SHIPPING",
        user_action: "SUBSCRIBE_NOW",
      },
    }),
  });
  const subJson = await subResp.json().catch(() => ({}));
  if (!subResp.ok || !subJson.id) {
    console.error("crearSuscripcionPaypal: PayPal rechazó la subscription:", subResp.status, subJson);
    throw new functions.https.HttpsError("internal", "No se pudo crear la suscripción en PayPal.");
  }
  const approveLink = (subJson.links || []).find((l) => l.rel === "approve");
  return { ok: true, subscriptionId: subJson.id, approveUrl: approveLink ? approveLink.href : null };
});

// ── confirmarSuscripcionPaypal ────────────────────────────────────────────────
// onCall (requireAuth). Tras aprobar en PayPal, verifica que la subscription esté
// ACTIVE (GET) y hace UPSERT del suscriptor + recibo. MONTO/meses del plan del doc.
// params: { campaignId, planId, subscriptionId, datos } → return: { ok, estado, vigenciaHasta }
exports.confirmarSuscripcionPaypal = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const campaignId = data && data.campaignId;
  const planId = data && data.planId;
  const subscriptionId = data && data.subscriptionId;
  if (!subscriptionId || typeof subscriptionId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta subscriptionId.");
  }
  const perfil = normalizarDatosSuscriptor(data && data.datos);
  const { campRef, plan, meses, chancesPorCiclo } = await leerCampanaYPlan(campaignId, planId);

  const accessToken = await getPaypalAccessToken();
  const resp = await fetch(`${paypalApiBase()}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: "GET",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.id) {
    console.error("confirmarSuscripcionPaypal: PayPal no devolvió la subscription:", resp.status, json);
    throw new functions.https.HttpsError("internal", "No se pudo verificar la suscripción en PayPal.");
  }
  const esActive = json.status === "ACTIVE";
  const esApproved = json.status === "APPROVED";
  if (!esActive && !esApproved) {
    throw new functions.https.HttpsError("failed-precondition", `La suscripción no está activa (status: ${json.status}).`);
  }

  const subId = `${uid}_${campaignId}`;
  const periodo = suscripcionPeriodoStr(new Date());
  const subRef = campRef.collection("suscriptores").doc(uid);
  const ahora = new Date();
  // Solo se acredita vigencia si PayPal confirmó el PRIMER cobro (status ACTIVE).
  // APPROVED = el usuario aprobó pero aún no hay cobro → queda PENDIENTE (no elegible).
  const vigenciaHasta = esActive ? sumarMeses(ahora, meses) : null;
  const reciboRef = subRef.collection("recibos").doc(`paypal_confirm_${periodo}`);

  await db.runTransaction(async (t) => {
    const sSnap = await t.get(subRef);
    const esNuevo = !sSnap.exists;
    const chancesTotal = chancesPorCiclo + (esNuevo ? 0 : Number((sSnap.data() || {}).chancesExtra) || 0);
    const base = {
      uid,
      ...perfil,
      planId,
      intervalo: plan.intervalo || null,
      meses,
      chancesPorCiclo,
      chancesExtra: esNuevo ? 0 : FieldValue.increment(0),
      chancesTotal,
      metodoPago: "paypal",
      paypalSubscriptionId: subscriptionId,
      // Lo que aceptó en PayPal (su plan de PayPal no cambia con el admin).
      precioUsd: Number(plan.precioUsd) || null,
      culqiCustomerId: null,
      culqiCardId: null,
      updatedAt: FieldValue.serverTimestamp(),
      ...(esNuevo ? { createdAt: FieldValue.serverTimestamp() } : {}),
    };
    if (esActive) {
      t.set(subRef, {
        ...base,
        estado: "activo",
        vigenciaHasta: admin.firestore.Timestamp.fromDate(vigenciaHasta),
        proximoCobro: admin.firestore.Timestamp.fromDate(vigenciaHasta),
        intentosFallidos: 0,
      }, { merge: true });
      // Recibo SOLO cuando hay cobro confirmado.
      t.set(reciboRef, {
        periodo,
        montoUsd: Number(plan.precioUsd) || null,
        moneda: "USD",
        metodoPago: "paypal",
        pagoId: subscriptionId,
        fecha: FieldValue.serverTimestamp(),
      }, { merge: true });
    } else {
      // PENDIENTE: se guarda para que el webhook (ACTIVATED/SALE.COMPLETED) lo active.
      // NO se acredita vigencia ni recibo → NO entra al pool del sorteo hasta pagar.
      t.set(subRef, { ...base, estado: "pendiente_pago" }, { merge: true });
    }
    if (esNuevo) incrementarContadorSuscriptores(t, campRef);
  });

  return esActive
    ? { ok: true, estado: "activo", vigenciaHasta: vigenciaHasta.toISOString(), subId }
    : { ok: true, estado: "pendiente_pago", vigenciaHasta: null, subId, pendiente: true };
});

// Verifica la FIRMA de un webhook de PayPal contra la API oficial
// /v1/notifications/verify-webhook-signature. FAIL-CLOSED: si falta PAYPAL_WEBHOOK_ID,
// faltan las cabeceras de transmisión, o la verificación no devuelve SUCCESS, retorna
// false y el evento NO se procesa. Esto impide que alguien FORJE un evento
// PAYMENT.SALE.COMPLETED para activar una suscripción sin pagar (lo que contaminaría
// la elegibilidad del sorteo). El PAYPAL_WEBHOOK_ID se obtiene al crear el webhook en
// el panel de PayPal y se configura como env var en Functions.
async function verificarFirmaPaypalWebhook(req) {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) {
    console.error("paypalSubscriptionWebhook: falta PAYPAL_WEBHOOK_ID; se rechaza el evento por seguridad.");
    return false;
  }
  const h = req.headers || {};
  const transmissionId = h["paypal-transmission-id"];
  const transmissionTime = h["paypal-transmission-time"];
  const certUrl = h["paypal-cert-url"];
  const authAlgo = h["paypal-auth-algo"];
  const transmissionSig = h["paypal-transmission-sig"];
  if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
    console.error("paypalSubscriptionWebhook: faltan cabeceras de firma de PayPal; se rechaza.");
    return false;
  }
  try {
    const accessToken = await getPaypalAccessToken();
    const resp = await fetch(`${paypalApiBase()}/v1/notifications/verify-webhook-signature`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        auth_algo: authAlgo,
        cert_url: certUrl,
        transmission_id: transmissionId,
        transmission_sig: transmissionSig,
        transmission_time: transmissionTime,
        webhook_id: webhookId,
        webhook_event: req.body,
      }),
    });
    const json = await resp.json().catch(() => ({}));
    return resp.ok && json.verification_status === "SUCCESS";
  } catch (e) {
    console.error("paypalSubscriptionWebhook: error verificando firma:", e.message);
    return false;
  }
}

// ── paypalSubscriptionWebhook (onRequest, endpoint NUEVO y separado) ───────────
// Maneja eventos de facturación recurrente de PayPal. VERIFICA LA FIRMA (fail-closed)
// e idempotente por id de evento (paypalSubEvents/{eventId} con t.create). NO toca el
// flujo de pago único de PayPal.
//  - PAYMENT.SALE.COMPLETED / BILLING.SUBSCRIPTION.ACTIVATED → extiende vigencia + recibo.
//  - BILLING.SUBSCRIPTION.CANCELLED → estado="cancelado".
//  - BILLING.SUBSCRIPTION.SUSPENDED / .EXPIRED → estado="vencido".
exports.paypalSubscriptionWebhook = functions.https.onRequest(async (req, res) => {
  try {
    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }
    // SEGURIDAD (dinero): sin firma válida no se procesa NADA (evita cobros forjados).
    const firmaOk = await verificarFirmaPaypalWebhook(req);
    if (!firmaOk) {
      return res.status(403).send("firma inválida");
    }
    const evento = (typeof req.body === "object" && req.body) || {};
    const eventId = evento.id;
    const eventType = evento.event_type;
    if (!eventId || !eventType) {
      return res.status(400).send("evento inválido");
    }

    // Idempotencia por id de evento (lock t.create). Si ya se procesó, 200 y salir.
    const evRef = db.collection("paypalSubEvents").doc(String(eventId));
    try {
      const nuevo = await db.runTransaction(async (t) => {
        const s = await t.get(evRef);
        if (s.exists) return false;
        t.create(evRef, { eventType, receivedAt: FieldValue.serverTimestamp() });
        return true;
      });
      if (!nuevo) return res.status(200).send("evento ya procesado");
    } catch (e) {
      console.warn("paypalSubscriptionWebhook: fallo lock de idempotencia:", e.message);
      // Se continúa: las escrituras abajo son idempotentes por naturaleza.
    }

    const recurso = evento.resource || {};
    // subscriptionId: en eventos de subscription es resource.id; en SALE es billing_agreement_id.
    const subscriptionId = recurso.id || recurso.billing_agreement_id || null;
    // custom_id = "campaignId|planId|uid" (lo pusimos al crear la subscription).
    let customId = recurso.custom_id || recurso.custom || null;

    // Localiza el suscriptor por paypalSubscriptionId (collectionGroup, 1 doc).
    let subRef = null;
    let subData = null;
    if (subscriptionId) {
      try {
        const q = await db.collectionGroup("suscriptores")
          .where("paypalSubscriptionId", "==", String(subscriptionId))
          .limit(1)
          .get();
        if (!q.empty) { subRef = q.docs[0].ref; subData = q.docs[0].data() || {}; }
      } catch (e) {
        console.warn("paypalSubscriptionWebhook: fallo buscando suscriptor:", e.message);
      }
    }
    // Fallback por custom_id si aún no existe el doc (evento llegó antes de confirmar).
    if (!subRef && customId && typeof customId === "string" && customId.includes("|")) {
      const [campId, , uidCustom] = customId.split("|");
      if (campId && uidCustom) {
        const posibleRef = db.collection("sorteos_suscripcion").doc(campId).collection("suscriptores").doc(uidCustom);
        const s = await posibleRef.get();
        if (s.exists) { subRef = posibleRef; subData = s.data() || {}; } // no crear fantasma desde el webhook
      }
    }

    if (!subRef) {
      // No hay suscriptor local todavía: se ACK igual (idempotente) para no reintentar infinito.
      console.log("paypalSubscriptionWebhook: sin suscriptor local para", subscriptionId, eventType);
      return res.status(200).send("ok (sin suscriptor local)");
    }

    const campRef = subRef.parent.parent;
    const ahora = new Date();
    const periodo = suscripcionPeriodoStr(ahora);

    if (eventType === "PAYMENT.SALE.COMPLETED" || eventType === "BILLING.SUBSCRIPTION.ACTIVATED") {
      // Cobro recurrente OK: extiende vigencia por los meses del plan + recibo.
      let meses = Number(subData && subData.meses) || 1;
      let montoUsd = null;
      try {
        const campSnap = await campRef.get();
        const planes = campSnap.exists && Array.isArray(campSnap.data().planes) ? campSnap.data().planes : [];
        const plan = planes.find((p) => p && p.id === (subData && subData.planId)) || {};
        // El intervalo y el monto del suscriptor (su plan de PayPal no cambia aunque
        // el admin cambie el plan): lo cobrado por PayPal manda.
        if (!(Number(subData && subData.meses) > 0) && Number.isInteger(Number(plan.meses)) && Number(plan.meses) > 0) meses = Number(plan.meses);
        montoUsd = (recurso.amount && Number(recurso.amount.total)) || Number(subData && subData.precioUsd) || Number(plan.precioUsd) || null;
      } catch (_e) { /* usa defaults */ }
      const nuevaVigencia = sumarMeses(ahora, meses);
      const pagoId = recurso.id || `${eventId}`;
      const reciboRef = subRef.collection("recibos").doc(`paypal_${pagoId}`);
      await db.runTransaction(async (t) => {
        t.set(subRef, {
          estado: "activo",
          vigenciaHasta: admin.firestore.Timestamp.fromDate(nuevaVigencia),
          proximoCobro: admin.firestore.Timestamp.fromDate(nuevaVigencia),
          intentosFallidos: 0,
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        t.set(reciboRef, {
          periodo, montoUsd, moneda: "USD", metodoPago: "paypal",
          pagoId, fecha: FieldValue.serverTimestamp(),
        }, { merge: true });
      });
    } else if (eventType === "BILLING.SUBSCRIPTION.CANCELLED") {
      await subRef.set({ estado: "cancelado", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    } else if (eventType === "BILLING.SUBSCRIPTION.SUSPENDED" || eventType === "BILLING.SUBSCRIPTION.EXPIRED") {
      await subRef.set({ estado: "vencido", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    } else {
      console.log("paypalSubscriptionWebhook: evento ignorado:", eventType);
    }

    return res.status(200).send("ok");
  } catch (e) {
    // Nunca 500 al webhook por errores propios (evita reintentos infinitos de PayPal).
    console.error("paypalSubscriptionWebhook error:", e);
    return res.status(200).send("error handled");
  }
});

// ── decidirGanadoresSuscripcion ───────────────────────────────────────────────
// onCall (callerIsAdmin). Sorteo JUSTO entre suscriptores ELEGIBLES (estado=="activo"
// AND vigenciaHasta>=now). peso=max(1,chancesTotal). REUSA crearDrbgSha256 +
// elegirGanadoresPonderado + semilla crypto + poolHash (mismo motor auditable que
// decidirGanadoresSorteo). Lock t.create sorteos_realizados/{drawId}. excluirUids
// activa el modo re-sorteo (arrayUnion en la campaña).
// params: { campaignId, numGanadores?, excluirUids? }
// return: { ok, drawId, ganadores, totalElegibles, seed, poolHash }
exports.decidirGanadoresSuscripcion = functions.https.onCall(async (data, context) => {
  requireAuth(context);
  if (!(await callerIsAdmin(context, ["campanas"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede decidir ganadores.");
  }
  const adminUid = context.auth.uid;

  const campaignId = data && data.campaignId;
  if (!campaignId || typeof campaignId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta campaignId.");
  }
  const excluirUids = Array.isArray(data && data.excluirUids)
    ? data.excluirUids.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
    : [];
  const excluirSet = new Set(excluirUids);
  const esReSorteo = excluirUids.length > 0;

  const campRef = db.collection("sorteos_suscripcion").doc(campaignId);
  const campSnap = await campRef.get();
  if (!campSnap.exists) {
    throw new functions.https.HttpsError("not-found", "La campaña no existe.");
  }
  const campana = campSnap.data() || {};

  let numGanadores = Number(data && data.numGanadores);
  if (!Number.isInteger(numGanadores) || numGanadores <= 0) numGanadores = Number(campana.numGanadores);
  if (!Number.isInteger(numGanadores) || numGanadores <= 0) numGanadores = 1;

  // Lee suscriptores ELEGIBLES server-side (paginado): estado activo + vigencia futura.
  const ahoraTs = admin.firestore.Timestamp.fromDate(new Date());
  const suscriptoresCol = campRef.collection("suscriptores");
  const elegibles = [];
  let cursor = null;
  for (let pagina = 0; pagina < 50; pagina += 1) {
    let q = suscriptoresCol
      .where("estado", "==", "activo")
      .where("vigenciaHasta", ">=", ahoraTs)
      .orderBy("vigenciaHasta", "asc")
      .limit(SUSCRIPCION_ELEGIBLES_PAGE_SIZE);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    if (snap.empty) break;
    for (const d of snap.docs) {
      const p = d.data() || {};
      if (excluirSet.has(d.id)) continue;
      elegibles.push({ uid: d.id, ...p });
    }
    cursor = snap.docs[snap.docs.length - 1];
    if (snap.size < SUSCRIPCION_ELEGIBLES_PAGE_SIZE) break;
  }

  if (elegibles.length === 0) {
    throw new functions.https.HttpsError("failed-precondition", "No hay suscriptores elegibles (con pago vigente) para sortear.");
  }

  // POOL PONDERADO: peso = max(1, chancesTotal). Más meses de plan = más chances.
  const pool = elegibles.map((p) => ({
    uid: p.uid,
    nombre: p.nombre || p.correo || "Suscriptor",
    correo: p.correo || null,
    telefono: p.telefono || null,
    peso: Math.max(1, Number(p.chancesTotal) || 0),
  }));
  const nEfectivo = Math.min(numGanadores, pool.length);

  // RNG SEGURO Y AUDITABLE (mismo motor que decidirGanadoresSorteo).
  const seed = crypto.randomBytes(32).toString("hex");
  const nextIntBelow = crearDrbgSha256(seed);
  const poolOrdenado = pool
    .map((p) => ({ uid: p.uid, peso: p.peso }))
    .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  const poolHash = crypto.createHash("sha256").update(JSON.stringify(poolOrdenado)).digest("hex");

  const elegidos = elegirGanadoresPonderado(pool, nEfectivo, nextIntBelow);
  const ganadoresEvidencia = elegidos.map((g) => ({
    uid: g.uid, nombre: g.nombre, correo: g.correo, telefono: g.telefono, pesoUsado: g.peso,
  }));
  const ganadoresCompactos = elegidos.map((g) => ({ uid: g.uid, nombre: g.nombre }));

  const drawRef = campRef.collection("sorteos_realizados").doc();
  const drawId = drawRef.id;

  try {
    await db.runTransaction(async (t) => {
      t.create(drawRef, {
        seed,
        poolHash,
        totalElegibles: elegibles.length,
        numGanadores: nEfectivo,
        ganadores: ganadoresEvidencia,
        excluirUids,
        decididoPor: adminUid,
        algoritmo: "HMAC/SHA256-DRBG",
        createdAt: FieldValue.serverTimestamp(),
      });
      // Fija ganadores en el doc de campaña (arrayUnion en re-sorteo; set en cierre normal).
      if (esReSorteo) {
        t.set(campRef, { ganadores: FieldValue.arrayUnion(...ganadoresCompactos), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      } else {
        t.set(campRef, { ganadores: ganadoresCompactos, ultimoSorteoAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("decidirGanadoresSuscripcion error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo decidir a los ganadores.");
  }

  return { ok: true, drawId, ganadores: ganadoresEvidencia, totalElegibles: elegibles.length, seed, poolHash };
});

// ── cancelarSuscripcion ───────────────────────────────────────────────────────
// onCall (requireAuth). El propio usuario cancela SU suscripción. Si es PayPal,
// cancela la subscription en PayPal (deja de cobrar). Si es Culqi, el cron ignora
// los cancelados. La vigenciaHasta se respeta hasta el fin del periodo ya pagado.
// params: { campaignId } → return: { ok, estado, vigenciaHasta }
exports.cancelarSuscripcion = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const campaignId = data && data.campaignId;
  if (!campaignId || typeof campaignId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta campaignId.");
  }
  const subRef = db.collection("sorteos_suscripcion").doc(campaignId).collection("suscriptores").doc(uid);
  const snap = await subRef.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError("not-found", "No tienes una suscripción en esta campaña.");
  }
  const sub = snap.data() || {};

  // PayPal: cancela la subscription para detener el auto-débito.
  if (sub.metodoPago === "paypal" && sub.paypalSubscriptionId) {
    try {
      const accessToken = await getPaypalAccessToken();
      const resp = await fetch(
        `${paypalApiBase()}/v1/billing/subscriptions/${encodeURIComponent(sub.paypalSubscriptionId)}/cancel`,
        {
          method: "POST",
          headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "Cancelada por el usuario desde WALA." }),
        }
      );
      if (!resp.ok && resp.status !== 422) {
        // 422 = ya estaba cancelada/inactiva; no es un error real para el usuario.
        const j = await resp.json().catch(() => ({}));
        console.warn("cancelarSuscripcion: PayPal no canceló limpio:", resp.status, j);
      }
    } catch (e) {
      console.warn("cancelarSuscripcion: fallo cancelando en PayPal (se marca cancelado igual):", e.message);
    }
  }

  await subRef.set({ estado: "cancelado", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return {
    ok: true,
    estado: "cancelado",
    vigenciaHasta: sub.vigenciaHasta && sub.vigenciaHasta.toDate ? sub.vigenciaHasta.toDate().toISOString() : null,
  };
});

// ── grantChancesSuscripcion ───────────────────────────────────────────────────
// onCall (callerIsAdmin). Ajusta chancesExtra/chancesTotal de un suscriptor
// identificado por correo/telefono/dni (permite negativo; clamp chancesTotal>=0).
// Molde grantRaffleChancesSecure. params: { campaignId, correo?, telefono?, dni?, chances, motivo }
// return: { ok, uid, chancesTotal }
exports.grantChancesSuscripcion = functions.https.onCall(async (data, context) => {
  requireAuth(context);
  if (!(await callerIsAdmin(context, ["campanas"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede ajustar chances.");
  }
  const adminUid = context.auth.uid;

  const campaignId = data && data.campaignId;
  if (!campaignId || typeof campaignId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Falta campaignId.");
  }
  const chances = Number(data && data.chances);
  if (!Number.isInteger(chances) || chances === 0) {
    throw new functions.https.HttpsError("invalid-argument", "chances debe ser un entero distinto de 0.");
  }
  const motivo = data && typeof data.motivo === "string" ? data.motivo.trim() : null;

  const correo = data && data.correo ? String(data.correo).trim().toLowerCase() : null;
  const telefono = data && data.telefono ? String(data.telefono).replace(/\s+/g, "") : null;
  const dni = data && data.dni ? String(data.dni).replace(/\s+/g, "") : null;
  if (!correo && !telefono && !dni) {
    throw new functions.https.HttpsError("invalid-argument", "Indica al menos correo, teléfono o DNI del suscriptor.");
  }

  const campRef = db.collection("sorteos_suscripcion").doc(campaignId);
  const suscriptoresCol = campRef.collection("suscriptores");

  // Resuelve el uid del suscriptor EXISTENTE (no crea fantasmas).
  let uid = null;
  try {
    const consultas = [];
    if (correo) consultas.push(["correo", correo]);
    if (telefono) consultas.push(["telefono", telefono]);
    if (dni) consultas.push(["dni", dni]);
    for (const [campo, valor] of consultas) {
      const snap = await suscriptoresCol.where(campo, "==", valor).limit(1).get();
      if (!snap.empty) { uid = snap.docs[0].id; break; }
    }
  } catch (e) {
    console.warn("grantChancesSuscripcion: fallo buscando suscriptor:", e.message);
  }
  if (!uid) {
    throw new functions.https.HttpsError("failed-precondition", "No se encontró un suscriptor con esos datos en esta campaña.");
  }

  const subRef = suscriptoresCol.doc(uid);
  const auditRef = campRef.collection("chancesAjustes").doc();

  try {
    const chancesTotalFinal = await db.runTransaction(async (t) => {
      const pSnap = await t.get(subRef);
      if (!pSnap.exists) {
        throw new functions.https.HttpsError("failed-precondition", "El suscriptor ya no existe.");
      }
      const p = pSnap.data() || {};
      const extraActual = Number(p.chancesExtra) || 0;
      const totalActual = Number(p.chancesTotal) || 0;
      const nuevoExtra = Math.max(0, extraActual + chances);
      const nuevoTotal = Math.max(0, totalActual + chances);
      t.set(subRef, {
        chancesExtra: nuevoExtra,
        chancesTotal: nuevoTotal,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      t.create(auditRef, {
        uid, chances, motivo, por: adminUid,
        chancesTotalAntes: totalActual, chancesTotalDespues: nuevoTotal,
        at: FieldValue.serverTimestamp(),
      });
      return nuevoTotal;
    });
    return { ok: true, uid, chancesTotal: chancesTotalFinal };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("grantChancesSuscripcion error:", e);
    throw new functions.https.HttpsError("internal", "No se pudieron ajustar las chances.");
  }
});

// ── Kenta: avisos de cambio de etapa del ERP Wala ───────────────────────────
// Solo observa cambios futuros de estadoGeneral. Kenta decide, según la
// configuración del tenant, si existe una plantilla activa y si corresponde
// enviar. La firma y el eventId hacen el callback autenticado e idempotente.
// Foundation only: no messages, payment writes, or additional Firestore reads.
exports.notifyKentaCollectionChanged = functions.runWith({
  failurePolicy: true, timeoutSeconds: 30, memory: '128MB', maxInstances: 2,
}).firestore.document('pedidos/{pedidoId}').onWrite(async (change, context) => {
  const { buildSignal, deliver } = require('./kentaCollectionSignal');
  const signal = buildSignal(change, context, {
    owner: process.env.KENTA_COLLECTION_SOURCE_TENANT,
    project: process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT,
  });
  if (!signal) return null;
  const result = await deliver(signal, {
    url: process.env.KENTA_COLLECTION_CALLBACK_URL || 'https://kenta.pe/api/integrations/wala/order-collection-webhook',
    secret: process.env.KENTA_ORDER_STAGE_CALLBACK_SECRET || process.env.KENTA_PAYMENT_CALLBACK_SECRET,
  });
  console.info('kenta_collection_signal', result);
  return null;
});

exports.notifyKentaOrderStageChanged = functions.firestore
  .document("pedidos/{pedidoId}")
  .onUpdate(async (change, context) => {
    const before = change.before.data() || {};
    const after = change.after.data() || {};
    const previousStage = String(before.estadoGeneral || "").trim();
    const currentStage = String(after.estadoGeneral || "").trim();

    if (!currentStage || currentStage === previousStage) return null;

    const callbackUrl = String(
      process.env.KENTA_ORDER_STAGE_CALLBACK_URL
      || "https://kenta.pe/api/integrations/wala/order-stage-webhook"
    ).trim();
    const callbackSecret = String(
      process.env.KENTA_ORDER_STAGE_CALLBACK_SECRET
      || process.env.KENTA_PAYMENT_CALLBACK_SECRET
      || ""
    ).trim();
    if (!callbackUrl || !callbackSecret) {
      throw new Error("El callback de etapas hacia Kenta no está configurado.");
    }

    const updateMillis = change.after.updateTime
      ? change.after.updateTime.toMillis()
      : Date.now();
    const payload = {
      event: "order.stage.changed",
      event_id: `${context.params.pedidoId}:${updateMillis}:${currentStage}`,
      order_id: String(after.id || context.params.pedidoId),
      firestore_id: String(context.params.pedidoId),
      previous_stage: previousStage,
      current_stage: currentStage,
      order: after,
    };
    const raw = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto
      .createHmac("sha256", callbackSecret)
      .update(`${timestamp}.${raw}`, "utf8")
      .digest("hex");

    const response = await fetch(callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-wala-timestamp": timestamp,
        "x-wala-signature": signature,
      },
      body: raw,
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`Kenta order-stage callback HTTP ${response.status}: ${detail.slice(0, 300)}`);
    }
    return null;
  });


// ── Admin → Fechas importantes → "Fechas de Usuarios" ────────────────────────
// Antes el panel leía en el navegador los ~6.200 perfiles COMPLETOS (3,2 MB)
// para quedarse con los ~200 que anotaron personas: tardaba mucho. Acá se leen
// solo email + giftRecipients y se devuelve una fila por fecha, ya filtrada.
exports.adminFechasDeUsuarios = functions.https.onCall(async (data, context) => {
  if (!(await callerIsAdmin(context, ["campanas"]))) {
    throw new functions.https.HttpsError("permission-denied", "Solo un administrador puede ver esto.");
  }
  const snap = await db.collection(PORTAL_USERS_COLLECTION).select("email", "giftRecipients").get();
  const fechas = [];
  snap.forEach((doc) => {
    const u = doc.data();
    if (!Array.isArray(u.giftRecipients)) return;
    u.giftRecipients.forEach((r) => {
      if (!r || !Array.isArray(r.events)) return;
      r.events.forEach((ev) => {
        if (!ev) return;
        fechas.push({
          userId: doc.id,
          userEmail: u.email || "Sin correo",
          recipientId: r.id || null,
          recipientName: r.name || "Sin nombre",
          recipientRole: r.roleDisplay || "Otro",
          recipientGender: r.gender || "",
          recipientRoleKey: r.roleKey || "otros",
          recipientBudget: r.budget || "",
          selectedCategories: r.selectedCategories || [],
          categoryAnswers: r.categoryAnswers || {},
          familySet: r.familySet || false,
          familyAnswers: r.familyAnswers || {},
          eventId: ev.id || null,
          eventType: ev.type || "",
          eventDate: ev.date || "",
        });
      });
    });
  });
  return { fechas };
});

// Mobile customer checkout reuses the web's preparation, Culqi charge and ERP
// materialization above. Legacy clients retain their shipping contract.
const mobileCheckout = require('./mobileCheckout');
// Las creaciones del carrito móvil: se leen del servidor (dueño, estado y archivos los valida mobileCheckout).
async function readMobileDesigns(ids) {
  const snapshots = await db.getAll(...ids.map((id) => db.collection('designs').doc(id)));
  return new Map(snapshots.filter((snapshot) => snapshot.exists).map((snapshot) => [snapshot.id, snapshot.data()]));
}
async function readMobileProducts(ids) {
  const snapshots = await db.getAll(...ids.map((id) => db.collection('productos_wala').doc(id)));
  return new Map(snapshots.filter((snapshot) => snapshot.exists).map((snapshot) => [snapshot.id, snapshot.data()]));
}
function mobileCheckoutError(error) {
  if (error instanceof functions.https.HttpsError) return error;
  if (['validation', 'invalid-argument'].includes(error && error.code)) return new functions.https.HttpsError('failed-precondition', error.message);
  return new functions.https.HttpsError('internal', 'No pudimos preparar este pago. Revisa tu carrito e inténtalo otra vez.');
}
function mobileCheckoutResponse(id, intent) {
  return { ...mobileCheckout.view(id, intent), publicKey: process.env.CULQI_PUBLIC_KEY || null };
}
exports.getMobileCheckoutStatusSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  if (data?.expectedUid && data.expectedUid !== uid) throw new functions.https.HttpsError('unauthenticated', 'La sesión cambió.');
  // coupons: este servidor ya revalida y descuenta el cupón del pago móvil (la app solo ofrece el campo entonces).
  // coins: acepta monedas en el pago móvil (las reserva al preparar y las devuelve al cancelar).
  // gifts: acepta "Es un regalo" (giftDetails del pedido, el que abre /regalo/:orderId).
  // savedCards: cobra con una tarjeta guardada y guarda la nueva ("Guardar esta tarjeta"), sin 3DS, como la web.
  // whatsapp: el pedido de la app se puede terminar por WhatsApp (crearSolicitudWhatsappSecure) y ya no se cancela.
  // balance + publicKey: la app paga el saldo de un pedido con el formulario de Culqi (processCulqiPayment con
  // metadata.pedidoId, como la web: sin 3DS); la llave pública es la misma del checkout.
  // talCual: vende las prendas de Crear con seVendeTalCual como un producto de la tienda (con la talla de su color).
  // giftDelivery: el regalo de una lista de deseos lleva su fecha de entrega, la ocasión y el código de la lista.
  // welcomeBalance: acepta el saldo de bienvenida (semana de bienvenida, primeraCompra.js) en el pago móvil.
  // guest: acepta comprar sin cuenta (sesión anónima) lo de la tienda, desde la landing de un producto, como la web.
  if (data?.capabilities) return { contract: mobileCheckout.CONTRACT, coupons: true, creations: true, combos: true, coins: true, gifts: true, savedCards: true, whatsapp: true, talCual: true, giftDelivery: true,
    welcomeBalance: true, guest: true,
    balance: true, publicKey: /^pk_(test|live)_/.test(process.env.CULQI_PUBLIC_KEY || '') ? process.env.CULQI_PUBLIC_KEY : null,
    enabled: process.env.MOBILE_CHECKOUT_ENABLED === 'true' && /^pk_(test|live)_/.test(process.env.CULQI_PUBLIC_KEY || '') };
  try {
    const { id } = mobileCheckout.identity({ contract: mobileCheckout.CONTRACT, requestId: data && data.requestId }, uid);
    const snapshot = await db.collection(CHECKOUT_INTENTS_COLLECTION).doc(id).get();
    if (!snapshot.exists) return null;
    const intent = snapshot.data();
    if (intent.uid !== uid) throw new functions.https.HttpsError('permission-denied', 'Este pago no pertenece a tu cuenta.');
    return mobileCheckoutResponse(id, intent);
  } catch (error) { throw mobileCheckoutError(error); }
});
exports.cancelMobileCheckoutSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  try {
    const { id } = mobileCheckout.identity({ contract: mobileCheckout.CONTRACT, requestId: data && data.requestId }, uid);
    const ref = db.collection(CHECKOUT_INTENTS_COLLECTION).doc(id);
    const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) return;
      const intent = snapshot.data();
      if (intent.uid !== uid || !intent.mobile) throw new functions.https.HttpsError('permission-denied', 'Este pago no pertenece a tu cuenta.');
      if (['paid_order_created', 'cobrando'].includes(intent.status)) throw new functions.https.HttpsError('failed-precondition', 'El pago está en comprobación o ya se completó. Consulta su estado antes de continuar.');
      // Pedido por WhatsApp: ya está en el ERP con sus monedas reservadas; cancelar aquí las devolvería.
      if (intent.whatsappSolicitado === true) throw new functions.https.HttpsError('failed-precondition', 'Ya pediste este pedido por WhatsApp. Si quieres anularlo, escríbele al asesor.');
      // Las monedas que reservó este intento vuelven ya: una intención vencida no la libera reconciliarMonedasEnEspera
      // (solo mira las que siguen "prepared") ni el siguiente checkout (reservaCheckoutLiberable, tampoco).
      const reserva = intent.status === 'prepared' && Number(intent.totalesServidor?.monedas) > 0 ? await transaction.get(userRef) : null;
      const u = reserva && reserva.exists ? reserva.data() : null;
      const historial = Array.isArray(u?.historialMonedasEspera) ? [...u.historialMonedasEspera] : [];
      let devolver = 0;
      historial.forEach((entry, i) => {
        if (entry && entry.status === 'pending' && String(entry.orderId) === id) {
          devolver += Number(entry.amount) || 0;
          historial[i] = { ...entry, status: 'released', resolvedAt: new Date().toISOString(), motivo: 'cancelada' };
        }
      });
      transaction.update(ref, { status: 'vencida', updatedAt: FieldValue.serverTimestamp() });
      if (devolver > 0) {
        transaction.update(userRef, {
          monedas: FieldValue.increment(devolver),
          monedasEnEspera: Math.max(0, (Number(u.monedasEnEspera) || 0) - devolver),
          historialMonedasEspera: historial,
          ...(u.reservaMonedasCheckout && String(u.reservaMonedasCheckout.intentId) === id ? { reservaMonedasCheckout: FieldValue.delete() } : {}),
        });
      }
    });
    return { cancelled: true };
  } catch (error) { throw mobileCheckoutError(error); }
});

// Confirmaciones de pago de Walá, separadas de la actividad del navegador.
exports.recordCheckoutPaymentAnalytics = require('./productFunnel').recordCheckoutPaymentAnalytics;
exports.recordErpPaymentAnalytics = require('./productFunnel').recordErpPaymentAnalytics;

// ══ La Pichanga de Walito ═══════════════════════════════════════════════════════
// Fútbol de chapas para jugar solo (/pichanga). Todo pasa por estas funciones:
// el celular no lee ni escribe las colecciones del juego (pichangaProgreso,
// pichangaRetos, pichangaSemanas, pichangaJugadores, pichangaMeses), así que
// no hacen falta reglas nuevas para jugar. Detalle en
// src/componentes/kit/guia/JUEGOS.md ("La Pichanga de Walito: fase 2").
const PICHANGA_REWARD = 2;
const RANKING_PICHANGA_TOP = 20;
const RANKING_PICHANGA_LEER = 1000;

// Una partida ganada, comprobada. La app manda cada nivel o reto que gana:
// { modo: 'nivel' | 'reto', nivel | fecha, tiros: [[chapa, dx, dy]…], extras }.
// El servidor la repite con el mismo motor (copias generadas) y, si mete gol:
//  - paga +PICHANGA_REWARD si hoy no cobró (lastPichangaReward; fuente
//    "pichanga_daily" en el libro mayor)
//  - marca la misión del día ('pichanga_nivel' o 'pichanga_reto')
//  - el reto de hoy: pichangaRetos/{fecha}_{uid} (el mejor del día) y
//    pichangaSemanas/{lunes}_{uid}
//  - pichangaJugadores/{uid}: días jugados y el nivel más alto (el top)
//  - pichangaMeses/{mes}_{uid}: los goles del mes (cada nivel y el reto
//    cuentan una vez por día)
// Devuelve { success, reward, ya, toques, estrellas, mejor, record, golesMes }.
exports.registrarPartidaPichangaSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const hoy = limaTodayStr();
  let partida;
  try {
    partida = await pichanga.comprobarPartidaPichanga(data, hoy);
  } catch (e) {
    if (e.codigo) throw new functions.https.HttpsError(e.codigo, e.message);
    console.error("registrarPartidaPichangaSecure (comprobar) error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo comprobar la partida.");
  }
  const esReto = partida.modo === "reto";
  const [semana, mes] = await Promise.all([pichanga.semanaPichanga(hoy), pichanga.mesPichanga(hoy)]);
  const userRef = db.collection(PORTAL_USERS_COLLECTION).doc(uid);
  const accionesRef = db.collection("userActions").doc(uid + "_" + hoy);
  const retoRef = esReto ? db.collection("pichangaRetos").doc(hoy + "_" + uid) : null;
  const semanaRef = esReto ? db.collection("pichangaSemanas").doc(semana + "_" + uid) : null;
  const jugadorRef = db.collection("pichangaJugadores").doc(uid);
  const mesRef = db.collection("pichangaMeses").doc(mes + "_" + uid);
  const statsRef = db.collection("pichangaStats").doc(hoy);
  // El reto patrocinado (pichangaPatrocinios/{hoy}, lo pone el admin) da un
  // cupón de la marca: uno por persona y día (el id del cupón lo asegura)
  // mientras quede cupo, como en las Bolitas.
  const patrocinioRef = esReto ? db.collection("pichangaPatrocinios").doc(hoy) : null;
  const cuponRef = esReto ? db.collection("userCoupons").doc("pichanga_reto_" + hoy + "_" + uid) : null;

  try {
    return await db.runTransaction(async (t) => {
      const [userSnap, accionesSnap, retoSnap, semanaSnap, jugadorSnap, mesSnap, patrocinioSnap, cuponSnap] = await Promise.all([
        t.get(userRef),
        t.get(accionesRef),
        retoRef ? t.get(retoRef) : null,
        semanaRef ? t.get(semanaRef) : null,
        t.get(jugadorRef),
        t.get(mesRef),
        patrocinioRef ? t.get(patrocinioRef) : null,
        cuponRef ? t.get(cuponRef) : null,
      ]);
      if (!userSnap.exists) throw new functions.https.HttpsError("not-found", "Usuario no encontrado.");
      const u = userSnap.data();
      const nombre = bolitas.nombrePublico(u) || bolitas.nombrePublico({ displayName: context.auth.token.name });

      let reward = 0;
      const ya = u.lastPichangaReward === hoy;
      if (!ya) {
        reward = PICHANGA_REWARD;
        const nuevoSaldo = (u.monedas || 0) + reward;
        t.update(userRef, { monedas: nuevoSaldo, lastPichangaReward: hoy });
        writeLedger(t, uid, { type: "earn", amount: reward, source: "pichanga_daily", balanceAfter: nuevoSaldo });
      }

      const acciones = accionesSnap.exists ? { ...(accionesSnap.data().actions || {}) } : {};
      acciones[esReto ? "pichanga_reto" : "pichanga_nivel"] = true;
      t.set(accionesRef, { userId: uid, date: hoy, actions: acciones });

      let mejor = false;
      if (esReto) {
        const antes = retoSnap.exists ? retoSnap.data().toques : null;
        mejor = antes == null || partida.toques < antes;
        if (mejor) {
          t.set(retoRef, { uid, fecha: hoy, semana, nombre, toques: partida.toques, hecho: FieldValue.serverTimestamp() });
          const suma = pichanga.sumarRetoASemana(semanaSnap.exists ? semanaSnap.data() : null, hoy, partida.toques);
          t.set(semanaRef, { uid, semana, nombre, ...suma, hecho: FieldValue.serverTimestamp() });
        }
      }

      let cupon = null;
      const patrocinio = esReto && patrocinioSnap.exists ? bolitas.normalizarPatrocinio(patrocinioSnap.data()) : null;
      const entregados = patrocinio ? Number(patrocinioSnap.data().entregados) || 0 : 0;
      if (patrocinio && patrocinio.activo && entregados < patrocinio.cupo && !cuponSnap.exists) {
        cupon = crearCuponBolitas(t, cuponRef, uid, patrocinio.cupon, {
          origen: "pichanga_reto",
          titulo: "Reto del día: " + (patrocinio.marcaNombre || "La Pichanga de Walito"),
          marcaId: patrocinio.marcaId,
          marcaNombre: patrocinio.marcaNombre,
        });
        t.update(patrocinioRef, { entregados: FieldValue.increment(1) });
      }

      const jugadorAntes = jugadorSnap.exists ? jugadorSnap.data() : null;
      const jugador = bolitas.sumarJugador(jugadorAntes, hoy, partida.nivel || 0, { nombre, ahora: Date.now() });
      t.set(jugadorRef, jugador);
      const record = jugador.nivelMax > ((jugadorAntes && jugadorAntes.nivelMax) || 0);

      const mesAntes = mesSnap.exists ? mesSnap.data() : null;
      const sumaMes = pichanga.sumarGolesMes(mesAntes, mes, hoy, esReto ? "reto" : "n" + partida.nivel, partida.goles);
      if (sumaMes) t.set(mesRef, { uid, nombre, ...sumaMes, hecho: FieldValue.serverTimestamp() });
      const golesMes = sumaMes ? sumaMes.goles : (mesAntes && mesAntes.mes === mes ? mesAntes.goles || 0 : 0);

      // Las cifras del día para /admin/pichanga (cada partida comprobada suma una vez).
      const stats = {
        fecha: hoy,
        partidas: FieldValue.increment(1),
        goles: FieldValue.increment(partida.goles || 0),
        monedas: FieldValue.increment(reward),
      };
      if (esReto) stats.retos = FieldValue.increment(1);
      else {
        stats.niveles = FieldValue.increment(1);
        if (partida.nivel) stats.porNivel = { [String(partida.nivel)]: FieldValue.increment(1) };
      }
      if (!jugadorAntes) stats.nuevos = FieldValue.increment(1);
      t.set(statsRef, stats, { merge: true });

      return { success: true, reward, ya, toques: partida.toques, estrellas: partida.estrellas, mejor, record, golesMes, cupon };
    });
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("registrarPartidaPichangaSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo registrar la partida.");
  }
});

// El patrocinio del reto de hoy, para el juego: { patrocinio: { marcaId,
// marcaNombre, texto, quedan, ganado } } o { patrocinio: null } si no hay o
// está apagado. `ganado`: quien pregunta (con sesión) ya tiene el cupón de hoy.
exports.patrocinioPichangaSecure = functions.https.onCall(async (data, context) => {
  const uid = context.auth ? context.auth.uid : null;
  const hoy = limaTodayStr();
  try {
    const [snap, cuponSnap] = await Promise.all([
      db.collection("pichangaPatrocinios").doc(hoy).get(),
      uid ? db.collection("userCoupons").doc("pichanga_reto_" + hoy + "_" + uid).get() : null,
    ]);
    const p = snap.exists ? bolitas.normalizarPatrocinio(snap.data()) : null;
    if (!p || !p.activo) return { fecha: hoy, patrocinio: null };
    return {
      fecha: hoy,
      patrocinio: {
        marcaId: p.marcaId,
        marcaNombre: p.marcaNombre,
        texto: bolitas.textoCupon(p.cupon, p.marcaNombre),
        quedan: Math.max(0, p.cupo - (Number(snap.data().entregados) || 0)),
        ganado: Boolean(cuponSnap && cuponSnap.exists),
      },
    };
  } catch (e) {
    console.error("patrocinioPichangaSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo leer el patrocinio.");
  }
});

// Los rankings, uno por pedido ({ tabla }):
//  - 'reto': hoy (menos toques; empate, quien llegó antes) y la semana (más
//    retos; empate, menos toques en total)
//  - 'niveles': el nivel más alto que pasó cada uno
//  - 'goleadores': los goles del mes
// Los 20 primeros con el nombre corto y dónde va quien pregunta.
exports.getRankingPichangaSecure = functions.https.onCall(async (data, context) => {
  const uid = context.auth ? context.auth.uid : null;
  const tabla = data && data.tabla;
  const hoy = limaTodayStr();
  const fila = (d) => {
    const f = d.data();
    return { ...f, uid: f.uid || d.id, hecho: f.hecho && f.hecho.toMillis ? f.hecho.toMillis() : 0 };
  };
  const puestoDe = (lista) => (uid ? lista.findIndex((f) => f.uid === uid) + 1 || null : null);
  const publico = (f, k) => ({ puesto: k + 1, nombre: f.nombre || "Jugador", yo: Boolean(uid) && f.uid === uid });
  try {
    if (tabla === "reto") {
      const semana = await pichanga.semanaPichanga(hoy);
      const [diaSnap, semanaSnap] = await Promise.all([
        db.collection("pichangaRetos").where("fecha", "==", hoy).limit(RANKING_PICHANGA_LEER).get(),
        db.collection("pichangaSemanas").where("semana", "==", semana).limit(RANKING_PICHANGA_LEER).get(),
      ]);
      const dia = pichanga.ordenarRetoDia(diaSnap.docs.map(fila));
      const sem = pichanga.ordenarRetoSemana(semanaSnap.docs.map(fila));
      await completarNombresBolitas([...dia.slice(0, RANKING_PICHANGA_TOP), ...sem.slice(0, RANKING_PICHANGA_TOP)]);
      return {
        tabla, fecha: hoy, semana,
        hoy: dia.slice(0, RANKING_PICHANGA_TOP).map((f, k) => ({ ...publico(f, k), toques: f.toques })),
        semanal: sem.slice(0, RANKING_PICHANGA_TOP).map((f, k) => ({ ...publico(f, k), completados: f.completados, total: f.total })),
        yo: { hoy: puestoDe(dia), semana: puestoDe(sem), jugadoresHoy: dia.length, jugadoresSemana: sem.length },
      };
    }
    if (tabla === "niveles") {
      const snap = await db.collection("pichangaJugadores").orderBy("nivelMax", "desc").limit(RANKING_PICHANGA_LEER).get();
      const filas = bolitas.ordenarTopNiveles(snap.docs.map(fila));
      const top = filas.slice(0, RANKING_PICHANGA_TOP);
      await completarNombresBolitas(top);
      const k = uid ? filas.findIndex((f) => f.uid === uid) : -1;
      return {
        tabla,
        top: top.map((f, j) => ({ ...publico(f, j), nivel: f.nivelMax })),
        yo: { puesto: k >= 0 ? k + 1 : null, nivel: k >= 0 ? filas[k].nivelMax : null, jugadores: filas.length },
      };
    }
    if (tabla === "goleadores") {
      const mes = await pichanga.mesPichanga(hoy);
      const snap = await db.collection("pichangaMeses").where("mes", "==", mes).limit(RANKING_PICHANGA_LEER).get();
      const filas = pichanga.ordenarGoleadores(snap.docs.map(fila));
      const top = filas.slice(0, RANKING_PICHANGA_TOP);
      await completarNombresBolitas(top);
      const k = uid ? filas.findIndex((f) => f.uid === uid) : -1;
      return {
        tabla, mes,
        top: top.map((f, j) => ({ ...publico(f, j), goles: f.goles })),
        yo: { puesto: k >= 0 ? k + 1 : null, goles: k >= 0 ? filas[k].goles : null, jugadores: filas.length },
      };
    }
    throw new functions.https.HttpsError("invalid-argument", "Tabla desconocida.");
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("getRankingPichangaSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo cargar el ranking.");
  }
});

// El progreso en la cuenta (pichangaProgreso/{uid}): sin `progreso`, lo
// devuelve; con él, lo une con lo guardado (lo ganado no se pierde) y guarda
// el resultado. No vale dinero: el premio y los rankings salen de partidas
// comprobadas. → { progreso } (null si no hay nada guardado).
// ── La Pichanga de Walito: premios del mes ─────────────────────────────────────
// El día 1 a las 00:20 (Lima) se premia a los goleadores del mes que terminó,
// con lo que el admin puso en pichangaConfig/premios { activo, puestos:
// [{ desde, hasta, cupon, marcaId?, marcaNombre? }] }: un cupón a cada puesto
// (como los premios semanales de las Bolitas). El id del cupón (mes + uid) y
// pichangaPremios/{mes} evitan premiar dos veces si la tarea se repite.
function mesAnteriorPichanga(mes) {
  const [y, m] = mes.split("-").map(Number);
  return m === 1 ? (y - 1) + "-12" : y + "-" + String(m - 1).padStart(2, "0");
}

async function premiarMesPichanga(mes) {
  const marcaRef = db.collection("pichangaPremios").doc(mes);
  if ((await marcaRef.get()).exists) return { mes, ya: true };
  const config = await db.collection("pichangaConfig").doc("premios").get();
  const c = config.exists ? config.data() : null;
  if (!c || c.activo === false || !Array.isArray(c.puestos) || !c.puestos.length) return { mes, sinPremios: true };

  const snap = await db.collection("pichangaMeses").where("mes", "==", mes).limit(RANKING_PICHANGA_LEER).get();
  const filas = snap.docs.map((x) => {
    const f = x.data();
    return { ...f, hecho: f.hecho && f.hecho.toMillis ? f.hecho.toMillis() : 0 };
  });
  const orden = pichanga.ordenarGoleadores(filas).filter((f) => (f.goles || 0) > 0);
  const entregados = [];
  for (let k = 0; k < orden.length; k += 1) {
    const plantilla = bolitas.premioDePuesto(k + 1, c.puestos);
    if (!plantilla) continue;
    const premio = c.puestos.find((x) => k + 1 >= Number(x.desde) && k + 1 <= Number(x.hasta || x.desde)) || {};
    const ref = db.collection("userCoupons").doc("pichanga_mes_" + mes + "_" + orden[k].uid);
    try {
      await db.runTransaction(async (t) => {
        if ((await t.get(ref)).exists) return;
        crearCuponBolitas(t, ref, orden[k].uid, plantilla, {
          origen: "pichanga_mes",
          titulo: "Puesto " + (k + 1) + " en los goleadores de La Pichanga de Walito",
          marcaId: premio.marcaId || null,
          marcaNombre: premio.marcaNombre || null,
        });
      });
      entregados.push({ puesto: k + 1, uid: orden[k].uid, goles: orden[k].goles || 0 });
    } catch (e) {
      console.error("premiarMesPichanga: no se pudo premiar el puesto", k + 1, e);
    }
  }
  await marcaRef.set({ mes, entregados, jugadores: orden.length, hecho: FieldValue.serverTimestamp() });
  return { mes, entregados: entregados.length };
}

exports.premiarGoleadoresPichanga = onSchedule({
  schedule: "20 0 1 * *",
  timeZone: "America/Lima",
}, async () => {
  const mes = mesAnteriorPichanga(await pichanga.mesPichanga(limaTodayStr()));
  const r = await premiarMesPichanga(mes);
  console.log("premiarGoleadoresPichanga:", JSON.stringify(r));
});

// ── La Pichanga de Walito: el admin ────────────────────────────────────────────
// Una sola función para /admin/pichanga (solo admin), con `accion`:
//  - metricas { dias } → por día (pichangaStats), los jugadores (como en las
//    Bolitas: vuelven, siguen, dónde se traban, hasta dónde llegan), el
//    vestuario y los partidos contra Happy (del progreso guardado en cuentas)
//    y los rankings del momento
//  - leerPremios · guardarPremios { activo, puestos }
//  - premiarMes { mes: 'AAAA-MM' } (repetir a mano el premio de un mes)
//  - listarPatrocinios { desde } · guardarPatrocinio { fecha, patrocinio } ·
//    borrarPatrocinio { fecha } (el reto del día patrocinado, como en las Bolitas)
exports.adminPichangaSecure = functions.https.onCall(async (data, context) => {
  if (!(await callerIsAdmin(context, ["premios"]))) throw new functions.https.HttpsError("permission-denied", "Solo para administradores.");
  const d = data || {};
  const FECHA = /^\d{4}-\d{2}-\d{2}$/;
  try {
    switch (d.accion) {
      case "listarPatrocinios": {
        const desde = FECHA.test(String(d.desde)) ? String(d.desde) : limaTodayStr();
        const snap = await db.collection("pichangaPatrocinios").where("fecha", ">=", desde).limit(200).get();
        const patrocinios = snap.docs.map((x) => {
          const p = x.data();
          return { fecha: p.fecha, marcaId: p.marcaId, marcaNombre: p.marcaNombre, cupon: p.cupon, cupo: p.cupo, activo: p.activo, entregados: p.entregados || 0 };
        }).sort((a, b) => a.fecha.localeCompare(b.fecha));
        return { success: true, patrocinios };
      }
      case "guardarPatrocinio": {
        if (!FECHA.test(String(d.fecha))) throw new functions.https.HttpsError("invalid-argument", "Fecha inválida.");
        if (String(d.fecha) < limaTodayStr()) throw new functions.https.HttpsError("invalid-argument", "Ese día ya pasó.");
        const p = bolitas.normalizarPatrocinio(d.patrocinio);
        if (!p) throw new functions.https.HttpsError("invalid-argument", "Falta la marca, el cupón o el cupo.");
        const ref = db.collection("pichangaPatrocinios").doc(d.fecha);
        await db.runTransaction(async (t) => {
          const antes = await t.get(ref);
          t.set(ref, {
            ...p, fecha: d.fecha, texto: bolitas.textoCupon(p.cupon, p.marcaNombre),
            entregados: antes.exists ? Number(antes.data().entregados) || 0 : 0, actualizado: FieldValue.serverTimestamp(),
          });
        });
        return { success: true, patrocinio: p };
      }
      case "borrarPatrocinio": {
        if (!FECHA.test(String(d.fecha))) throw new functions.https.HttpsError("invalid-argument", "Fecha inválida.");
        await db.collection("pichangaPatrocinios").doc(d.fecha).delete();
        return { success: true };
      }
      case "metricas": {
        const dias = Math.min(60, Math.max(1, Math.floor(Number(d.dias)) || 14));
        const hoy = limaTodayStr();
        const desde = limaTodayStr(Date.now() - (dias - 1) * 86400000);
        const mes = await pichanga.mesPichanga(hoy);
        const [statsSnap, jugadoresSnap, progresoSnap, mesSnap] = await Promise.all([
          db.collection("pichangaStats").where("fecha", ">=", desde).get(),
          db.collection("pichangaJugadores").limit(5000).get(),
          db.collection("pichangaProgreso").limit(3000).get(),
          db.collection("pichangaMeses").where("mes", "==", mes).limit(RANKING_PICHANGA_LEER).get(),
        ]);
        const jugadores = jugadoresSnap.docs.map((x) => x.data());
        const recientes = jugadores.filter((j) => j.primerDia && j.primerDia >= limaTodayStr(Date.now() - 90 * 86400000));
        // Hasta dónde llegan: el nivel más alto de cada uno (todos).
        const llegan = {};
        for (const j of jugadores) if (j.nivelMax) llegan[j.nivelMax] = (llegan[j.nivelMax] || 0) + 1;
        // Del progreso guardado: el equipo puesto, la dificultad y los partidos.
        const equipos = {};
        const dificultad = {};
        const partidos = { jugados: 0, ganados: 0, personas: 0 };
        for (const x of progresoSnap.docs) {
          const p = x.data() || {};
          if (p.equipo) equipos[p.equipo] = (equipos[p.equipo] || 0) + 1;
          const jugados = Number(p.partidos && p.partidos.jugados) || 0;
          if (jugados > 0) {
            partidos.jugados += jugados;
            partidos.ganados += Number(p.partidos.ganados) || 0;
            partidos.personas += 1;
            const dif = p.dificultad || "normal";
            dificultad[dif] = (dificultad[dif] || 0) + 1;
          }
        }
        const fila = (f) => ({ nombre: f.nombre || "Jugador", goles: f.goles || 0, nivelMax: f.nivelMax || 0 });
        const goleadores = pichanga.ordenarGoleadores(mesSnap.docs.map((x) => {
          const f = x.data();
          return { ...f, hecho: f.hecho && f.hecho.toMillis ? f.hecho.toMillis() : 0 };
        })).slice(0, 10).map(fila);
        const top = bolitas.ordenarTopNiveles(jugadores).slice(0, 10).map(fila);
        const porDia = statsSnap.docs.map((x) => x.data()).sort((a, b) => a.fecha.localeCompare(b.fecha));
        return {
          success: true, desde, hasta: hoy, mes, porDia,
          jugadores: bolitas.metricasJugadores(recientes, hoy),
          totalJugadores: jugadores.length, llegan, equipos, dificultad, partidos, goleadores, top,
          cuentasConProgreso: progresoSnap.size,
        };
      }
      case "leerPremios": {
        const snap = await db.collection("pichangaConfig").doc("premios").get();
        const premiados = await db.collection("pichangaPremios").orderBy("mes", "desc").limit(6).get();
        return {
          success: true,
          premios: snap.exists ? snap.data() : null,
          premiados: premiados.docs.map((x) => ({ mes: x.data().mes, entregados: (x.data().entregados || []).length, jugadores: x.data().jugadores || 0 })),
        };
      }
      case "guardarPremios": {
        const puestos = (Array.isArray(d.puestos) ? d.puestos : []).slice(0, 10).map((x) => ({
          desde: Math.max(1, Math.floor(Number(x.desde)) || 1),
          hasta: Math.max(1, Math.floor(Number(x.hasta || x.desde)) || 1),
          cupon: bolitas.normalizarPlantillaCupon(x.cupon),
          marcaId: typeof x.marcaId === "string" && x.marcaId ? x.marcaId.slice(0, 80) : null,
          marcaNombre: String(x.marcaNombre || "").slice(0, 60) || null,
        })).filter((x) => x.cupon && x.hasta >= x.desde);
        await db.collection("pichangaConfig").doc("premios").set({ activo: d.activo !== false, puestos, actualizado: FieldValue.serverTimestamp() });
        return { success: true, puestos };
      }
      case "premiarMes": {
        if (!/^\d{4}-\d{2}$/.test(String(d.mes))) throw new functions.https.HttpsError("invalid-argument", "Mes inválido.");
        if (String(d.mes) >= await pichanga.mesPichanga(limaTodayStr())) throw new functions.https.HttpsError("failed-precondition", "Ese mes todavía no termina.");
        return { success: true, ...(await premiarMesPichanga(d.mes)) };
      }
      default:
        throw new functions.https.HttpsError("invalid-argument", "Acción desconocida.");
    }
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    console.error("adminPichangaSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo completar la acción.");
  }
});

exports.progresoPichangaSecure = functions.https.onCall(async (data, context) => {
  const uid = requireAuth(context);
  const ref = db.collection("pichangaProgreso").doc(uid);
  const enviado = data && data.progreso;
  try {
    if (enviado == null) {
      const snap = await ref.get();
      return { progreso: await pichanga.limpiarProgresoPichanga(snap.exists ? snap.data() : null) };
    }
    return await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const unido = await pichanga.unirProgresoPichanga(enviado, snap.exists ? snap.data() : null);
      t.set(ref, unido);
      return { progreso: unido };
    });
  } catch (e) {
    if (e.codigo) throw new functions.https.HttpsError(e.codigo, e.message);
    console.error("progresoPichangaSecure error:", e);
    throw new functions.https.HttpsError("internal", "No se pudo guardar el progreso.");
  }
});
