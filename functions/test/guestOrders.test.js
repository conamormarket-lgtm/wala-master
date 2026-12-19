const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { prepararInvitado, servicioInvitados, estadoPublico, corresponde } = require("../guestOrders");

test("la clave es aleatoria y solo se guarda su huella y el correo de compra normalizado", () => {
  const id = "PD-TEST0001";
  const payload = { numeroPedido: id, clienteCorreo: "  Comprador@Example.TEST ", email: "ajeno@example.test" };
  const a = prepararInvitado(id, payload);
  const b = prepararInvitado(id, payload);
  assert.notEqual(a.clave, b.clave);
  assert.match(a.clave, /^[A-F0-9]{24}$/);
  assert.deepEqual(Object.keys(a.registro).sort(), ["email", "hash"]);
  assert.equal(a.registro.email, "comprador@example.test");
  assert.equal(JSON.stringify(a.registro).includes(a.clave), false);
  assert.throws(() => prepararInvitado(id, { ...payload, clienteCorreo: "" }));
  assert.throws(() => prepararInvitado(id, { ...payload, numeroPedido: "PD-OTRO123" }));
});

test("no se acepta una coincidencia de número sin el vínculo original", () => {
  const numero = "PD-TEST0002";
  const intent = { uid: "temporal", guest: { email: "test@example.test" }, orderPayload: { numeroPedido: numero }, whatsappSolicitado: true };
  const web = { coleccion: "pedidos_web", id: numero, data: { buyerUid: intent.uid } };
  assert.equal(corresponde(web, intent, numero), true);
  assert.equal(corresponde(web, { ...intent, whatsappSolicitado: false }, numero), false);
  assert.equal(corresponde(web, { ...intent, uid: "otro" }, numero), false);
  assert.equal(corresponde({ coleccion: "pedidos", id: numero, data: {} }, intent, numero), false);
  assert.equal(corresponde({ ...web, data: { ...web.data, deletedAt: 1 } }, intent, numero), false);
});

test("se separan solicitud, cobro y estados de producción, reparto y anulación", () => {
  assert.equal(estadoPublico({}, { whatsappSolicitado: true }), "recibido");
  assert.equal(estadoPublico({}, { status: "paid_order_created", pedidoCreado: true }), "pagado");
  for (const [estadoGeneral, estado] of [["Impresión", "produccion"], ["En reparto", "enviado"],
    ["En pausa por stock", "pausa"], ["Anulado", "anulado"], ["Finalizado", "entregado"]]) {
    assert.equal(estadoPublico({ estadoGeneral, pagado: true }, {}), estado);
  }
});

// Solo con proyecto demo y emulador local explícito. No invoca pasarelas, WhatsApp ni SMTP.
const local = process.env.GCLOUD_PROJECT === "demo-wala" &&
  /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "") && !process.env.ERP_SERVICE_ACCOUNT;

test("Functions + Firestore: checkout, WhatsApp, seguimiento privado, recuperación y asociación tras verificar", { skip: !local }, async (t) => {
  const api = require("../index");
  const db = require("firebase-admin").firestore();
  t.after(() => db.terminate());
  const sufijo = randomUUID().toUpperCase();
  const clienteCorreo = "Persona-" + sufijo + "@example.test";
  const ctx = (uid, email, verificado) => ({
    auth: { uid, token: { email, email_verified: verificado, firebase: { sign_in_provider: email ? "password" : "anonymous" } } },
    rawRequest: { ip: "127.0.0.1-" + sufijo },
  });
  const anon = ctx("tmp-" + sufijo);
  const numero = "PD-" + Date.now().toString(36).toUpperCase() + "-" + sufijo.slice(-12);
  const productoId = "producto-" + sufijo;
  await db.doc("productos_wala/" + productoId).set({ name: "Prueba", price: 220, inStock: 5, visible: true });
  const orderPayload = { numeroPedido: numero, portalPseudoOrderId: numero, clienteCorreo, clienteNumeroDocumento: "12345678",
    montoTotal: 220, productos: { a: { productoId, precio: 220, cantidad: 1 } } };
  const { intentId, guestCode } = await api.prepareCheckoutPayment.run({ orderPayload }, anon);
  const ref = db.doc("checkout_payment_intents/" + intentId);
  const web = db.doc("pedidos_web/" + numero);
  const consultar = (clave) => api.consultarPedidoInvitado.run({ numero, clave }, { rawRequest: anon.rawRequest });
  const denegado = { code: "permission-denied" };
  await assert.rejects(consultar(guestCode), denegado);
  await assert.rejects(api.crearSolicitudWhatsappSecure.run({ intentId }, {}), denegado);
  await assert.rejects(api.crearSolicitudWhatsappSecure.run({ intentId }, ctx("otro")), denegado);
  await api.crearSolicitudWhatsappSecure.run({ intentId }, anon);
  await api.crearSolicitudWhatsappSecure.run({ intentId }, anon);
  assert.equal((await web.get()).data().clienteCorreo, clienteCorreo.toLowerCase());
  assert.equal(JSON.stringify((await web.get()).data()).includes(guestCode), false);
  await assert.rejects(consultar("0".repeat(24)), denegado);
  assert.deepEqual(await consultar(guestCode.match(/.{4}/g).join("-").toLowerCase()), { numero, estado: "recibido" });

  const enviados = [];
  const invitados = servicioInvitados({
    db, coleccion: "checkout_payment_intents", enviar: async (mail) => enviados.push(mail),
    buscar: async () => ({ id: numero, coleccion: "pedidos_web", data: (await web.get()).data() }),
  });
  const change = { before: { data: () => ({ status: "prepared" }) }, after: await ref.get() };
  await Promise.all([invitados.confirmar(change), invitados.confirmar(change)]);
  assert.equal(enviados.length, 1);
  const recibo = enviados.pop();
  assert.equal(recibo.confirmacion, true);
  assert.notEqual(recibo.codigo, guestCode);
  assert.deepEqual(await consultar(recibo.codigo), { numero, estado: "recibido" });
  const pedir = (email) => invitados.recuperar({ numero, email }, anon);
  assert.deepEqual(await pedir("otro@example.test"), { ok: true });
  assert.equal(enviados.length, 0);
  await pedir(clienteCorreo);
  await pedir(clienteCorreo);
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].email, clienteCorreo.toLowerCase());
  const intentos = await Promise.allSettled([consultar(enviados[0].codigo), consultar(enviados[0].codigo)]);
  assert.equal(intentos.filter((r) => r.status === "fulfilled").length, 1);
  await ref.update({ "guest.ultimoEnvio": 0 });
  await pedir(clienteCorreo);
  await ref.update({ "guest.otp.hasta": 1 });
  await assert.rejects(consultar(enviados[1].codigo), denegado);

  const uid = "real-" + sufijo;
  const listar = async (usuario) => (await api.misPedidosSecure.run({}, usuario)).pedidos.map((p) => p.id);
  await assert.rejects(listar(anon), denegado);
  assert.deepEqual(await listar(ctx(uid, clienteCorreo, false)), []);
  assert.deepEqual(await listar(ctx("otro-" + sufijo, "otra-" + clienteCorreo, true)), []);
  assert.equal((await ref.get()).data().guest.linkedUid, undefined);
  const cuenta = ctx(uid, clienteCorreo, true);
  await api.misPedidosSecure.run({ vincularInvitados: true }, cuenta);
  assert.equal((await ref.get()).data().guest.linkedUid, uid);
  assert.deepEqual(await listar(cuenta), [numero]);
  assert.deepEqual(await listar(ctx("otra-" + sufijo, clienteCorreo, true)), []);
  // El ERP nunca decide la identidad de una compra invitada.
  await web.update({ clienteCorreo: "otra-" + clienteCorreo.toLowerCase() });
  assert.deepEqual(await listar(ctx("otro-" + sufijo, "otra-" + clienteCorreo, true)), []);
  const erpId = "ERP-" + sufijo;
  await db.doc("pedidos/" + erpId).set({ origenPedidoWebId: numero, numeroPedido: erpId, estadoGeneral: "En reparto", clienteNombreCompleto: "Destinatario" });
  await web.delete();
  assert.deepEqual(await consultar(guestCode), { numero, estado: "enviado" });
  assert.deepEqual(await listar(cuenta), [erpId]);
  assert.deepEqual(await listar(ctx(uid, "nuevo-" + clienteCorreo, true)), [erpId]);
  assert.deepEqual(await listar(ctx("otra-" + sufijo, clienteCorreo, true)), []);

  // Segundo pedido del mismo comprador. Simula únicamente la escritura final
  // del servidor tras el cobro, sin llamar a una pasarela.
  const segundo = numero.replace("PD-", "PD-B");
  const prep = await api.prepareCheckoutPayment.run({
    orderPayload: { ...orderPayload, clienteCorreo: clienteCorreo.toLowerCase(), numeroPedido: segundo, portalPseudoOrderId: segundo },
  }, anon);
  await db.doc("pedidos_web/" + segundo).set({
    buyerUid: anon.auth.uid, numeroPedido: segundo, compraInvitada: true, pagado: true,
  });
  const pago = db.doc("checkout_payment_intents/" + segundo);
  await pago.update({ status: "paid_order_created", pedidoWebId: segundo, pedidoCreado: false });
  await assert.rejects(api.consultarPedidoInvitado.run({ numero: segundo, clave: prep.guestCode }, anon), denegado);
  await pago.update({ pedidoCreado: true });
  assert.deepEqual(await api.consultarPedidoInvitado.run({ numero: segundo, clave: prep.guestCode }, anon),
    { numero: segundo, estado: "pagado" });
  await assert.rejects(api.consultarPedidoInvitado.run({ numero: segundo, clave: guestCode }, anon), denegado);
  assert.deepEqual((await listar(cuenta)).sort(), [erpId, segundo].sort());
  assert.equal((await pago.get()).data().guest.linkedUid, uid);
});
