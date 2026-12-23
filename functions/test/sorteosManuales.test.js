"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { datosCampana, datosPago, comprobante, resolver, crearServicio } = require("../sorteosManuales");

const base = { nombre: "María Díaz", dni: "00112233", celular: "999000111", metodo: "Efectivo", centimos: 2150, cantidad: 3 };
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

test("Valida premios, cantidades, límite total y edición con un cliente antiguo", () => {
  const crear = premios => datosCampana({ nombre: "Demo", premios });
  for (const premios of [null, {}, [null], [{ nombre: " ", cantidad: 1 }], [{ nombre: "X", cantidad: 0 }],
    [{ nombre: "X", cantidad: 1.5 }], [{ nombre: "X", cantidad: 50 }, { nombre: "Y", cantidad: 1 }]]) {
    assert.throws(() => crear(premios), { code: "invalid-argument" });
  }
  const campana = crear([{ nombre: "  Vale   doble ", cantidad: 50 }]);
  assert.equal(campana.premio, "Vale doble");
  assert.throws(() => datosCampana({ nombre: "Demo", premio: "Vale" }, campana), { code: "failed-precondition" });
  assert.equal(datosCampana({ nombre: "Demo", premio: "Radio" }).premio, "Radio");
});

test("Precios unitarios y proveedor opcionales, con cero explícito y sin sobrescritura por clientes antiguos", () => {
  const basico = { nombre: "Radio", cantidad: 2 };
  const crear = valores => datosCampana({ nombre: "Demo", premios: [{ ...basico, ...valores }] });
  const anterior = crear({ costoCentimos: 0, ventaCentimos: 1995, proveedor: "  Donante   Uno " });
  assert.deepEqual(anterior.premios[0], { ...basico, costoCentimos: 0, ventaCentimos: 1995, proveedor: "Donante Uno" });
  assert.deepEqual(crear({ costoCentimos: null, ventaCentimos: null, proveedor: " " }).premios[0], basico);
  assert.equal(crear({ ventaCentimos: 99999999 }).premios[0].ventaCentimos, 99999999);
  for (const campo of ["costoCentimos", "ventaCentimos"]) {
    for (const valor of [-1, 1.5, "1500", 100000000, Infinity, NaN, false]) {
      assert.throws(() => crear({ [campo]: valor }), { code: "invalid-argument" });
    }
  }
  for (const proveedor of [123, {}, "x".repeat(161)]) {
    assert.throws(() => crear({ proveedor }), { code: "invalid-argument" });
  }
  const editar = { nombre: "Nuevo nombre", premios: [basico] };
  assert.throws(() => datosCampana(editar, anterior), { code: "failed-precondition" });
  assert.deepEqual(datosCampana({ ...editar, versionPremios: 2 }, anterior).premios, [basico]);
});

test("El orden guardado asigna un ganador distinto por unidad en ambas modalidades", () => {
  const entradas = [1, 2, 3].map(n => ({ ...base, dni: String(n), cantidad: 1, desde: n, hasta: n }));
  const campana = datosCampana({ nombre: "Demo", premios: [{ nombre: "Bici", cantidad: 1 }, { nombre: "Vale", cantidad: 2 }] });
  const fisico = { modalidad: "fisico", ganadores: 3, numeros: [2, 3, 1], premios: ["Ignorar"] };
  const motor = { crearDrbgSha256: () => () => 0, elegirGanadoresPonderado: pool => [pool[1], pool[2], pool[0]] };
  for (const modalidad of ["fisico", "digital"]) {
    const d = { ...fisico, modalidad };
    const resultado = resolver(entradas, d, motor, campana);
    assert.deepEqual(resultado.ganadores.map(g => [g.ticket, g.premio]), [[2, "Bici"], [3, "Vale"], [1, "Vale"]]);
    assert.throws(() => resolver(entradas, { ...d, ganadores: 1 }, motor, campana), /cada premio/);
    assert.throws(() => resolver(entradas.slice(1), d, motor, campana), /Faltan participantes/);
  }
  assert.throws(() => resolver(entradas, { ...fisico, numeros: [1, 1, 3] }, motor, campana), /por persona/);
  assert.throws(() => resolver(entradas, { ...fisico, numeros: [1] }, motor, campana), /Completa/);
  const anterior = resolver(entradas, fisico, motor, { premio: "Combo" });
  assert.deepEqual(anterior.ganadores.map(g => g.premio), ["Combo", "Combo", "Combo"]);
});

test("Valida DNI, celular, céntimos, tickets y referencia de pagos digitales", () => {
  for (const cambio of [{ dni: "123" }, { celular: "123" }, { cantidad: 0 }, { cantidad: 1.2 },
    { centimos: 21.55 }, { centimos: -1 }, { metodo: "Plin" }, { metodo: "Tarjeta" }]) {
    assert.throws(() => datosPago({ ...base, ...cambio }), { code: "invalid-argument" });
  }
  assert.equal(datosPago({ ...base, celular: "+51 999 000 111" }).celular, base.celular);
  assert.equal(datosPago({ ...base, operacion: " 00ab " }).operacion, "00AB");
});

test("Exige comprobante excepto para efectivo y descarta archivos ajenos", () => {
  assert.equal(comprobante(null, "Efectivo"), null);
  assert.equal(comprobante(png, "Yape").tipo, "image/png");
  assert.throws(() => comprobante(null, "Yape"));
  assert.throws(() => comprobante(Buffer.from("<script>alert(1)</script>").toString("base64"), "Plin"));
  assert.throws(() => comprobante("a".repeat(6000000), "Yape"));
});

test("Al sortear se suman los rangos de cada DNI, sin oportunidades base", () => {
  const pagos = [{ ...base, desde: 1, hasta: 3 }, { ...base, dni: "77777777", cantidad: 1, desde: 4, hasta: 4 },
    { ...base, cantidad: 2, desde: 5, hasta: 6 }];
  const motor = {
    crearDrbgSha256: () => n => n - 1,
    elegirGanadoresPonderado(pool) {
      assert.deepEqual(pool.map(p => p.peso), [5, 1]);
      return pool;
    },
  };
  const r = resolver(pagos, { modalidad: "digital", ganadores: 2 }, motor);
  assert.deepEqual(r.ganadores.map(g => g.ticket), [6, 4]);
  for (const numeros of [[1, 5], [1, 7]]) {
    assert.throws(() => resolver(pagos, { modalidad: "fisico", numeros, ganadores: 2 }));
  }
  assert.equal(resolver(pagos, { modalidad: "fisico", numeros: [4], ganadores: 1 }).ganadores[0].dni, "77777777");
});

test("Rechaza consultas sin sesión, de supervisión y sin permiso de clientes", async () => {
  const db = { collection: () => ({ doc: () => ({ get: async () => ({ data: () => ({ permissions: ["manage_design"] }) }) }) }) };
  const ejecutar = crearServicio({ db });
  await assert.rejects(ejecutar({}, {}), { code: "unauthenticated" });
  for (const token of [{ admin: true, metricsOnly: true }, { email: "user@demo.test", email_verified: true }, {}]) {
    await assert.rejects(ejecutar({ accion: "listar" }, { auth: { uid: "1", token } }), { code: "permission-denied" });
  }
});

test("Se requieren los dos permisos del panel o un perfil equivalente", async () => {
  const ctx = { auth: { uid: 'prueba', token: { email: 'prueba@example.com', email_verified: true } } };
  for (const [permissions, ok] of [[['campanas'], false], [['clientes'], false], [['clientes','campanas'], true],
    [['superadmin'], true], [['manage_clients'], true], [['manage_design'], false]]) {
    const db = { collection: () => ({
      doc: () => ({ get: async () => ({ exists: true, data: () => ({ permissions }) }) }),
      orderBy: () => ({ select: () => ({ get: async () => ({ docs: [] }) }) }),
    }) };
    const request = crearServicio({ db })({ accion: 'listar' }, ctx);
    if (ok) assert.deepEqual(await request, []);
    else await assert.rejects(request, { code: 'permission-denied' });
  }
});

const local = ["FIRESTORE_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST"]
  .every(key => /^(localhost|127\.0\.0\.1):\d+$/.test(process.env[key] || ""));

test("Emuladores: alta, comprobante, concurrencia, revisión, cierre y aislamiento", { skip: !local }, async t => {
  process.env.GCLOUD_PROJECT = "demo-wala";
  process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: "demo-wala", storageBucket: "demo-wala.appspot.com" });
  const servicio = require("../index").sorteosManualesAdmin;
  const admin = require("firebase-admin");
  const db = admin.firestore();
  const id = randomUUID();
  const ctx = { auth: { uid: "prueba", token: { admin: true } } };
  const llamar = (accion, args = {}) => servicio.run({ id, ...args, accion }, ctx);
  const reg = args => llamar("registrar", { ...base, pagoId: randomUUID(), ...args });
  const nuevo = { metodo: "Yape", operacion: "00-777", base64: png, pagoId: randomUUID() };
  try {
    await llamar("crear", { nombre: "Prueba local" });
    await Promise.all([reg(nuevo), reg(nuevo)]);
    let { campana, pagos } = await llamar("detalle");
    assert.equal(campana.registros, 1);
    assert.equal(campana.tickets, 0);
    assert.equal(pagos[0].archivo, undefined);
    assert.equal((await llamar("comprobante", { pagoId: nuevo.pagoId })).base64, png);
    const privado = (await db.doc('sorteos_manuales/' + id + '/pagos/' + nuevo.pagoId).get()).data().archivo.ruta;
    const url = 'http://' + process.env.FIREBASE_STORAGE_EMULATOR_HOST + '/v0/b/demo-wala.appspot.com/o/' + encodeURIComponent(privado);
    assert.ok([401, 403].includes((await fetch(url + '?alt=media')).status));
    const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
    if (/^(localhost|127\.0\.0\.1):\d+$/.test(authHost)) {
      const res = await fetch('http://' + authHost + '/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"returnSecureToken":true}',
      });
      const { idToken } = await res.json();
      assert.ok(idToken);
      const headers = { Authorization: 'Bearer ' + idToken };
      const ruta = 'http://' + process.env.FIRESTORE_EMULATOR_HOST +
        '/v1/projects/demo-wala/databases/(default)/documents/sorteos_manuales/' + id;
      for (const enlace of [ruta, ruta + '/pagos/' + nuevo.pagoId, url + '?alt=media']) {
        assert.equal((await fetch(enlace, { headers })).status, 403);
      }
      assert.equal((await fetch(ruta, { headers, method: 'PATCH', body: '{"fields":{}}' })).status, 403);
    }
    await assert.rejects(reg({ ...nuevo, pagoId: randomUUID(), operacion: "2222" }), { code: "already-exists" });
    await assert.rejects(reg({ ...nuevo, pagoId: randomUUID(), operacion: "00777",
      base64: Buffer.from("%PDF-1.7\nsample\n%%EOF").toString("base64") }), { code: "already-exists" });
    await assert.rejects(llamar("cerrar", { revision: campana.revision }), { code: "failed-precondition" });
    await llamar("revisar", { pagoId: nuevo.pagoId, estado: "rechazado", motivo: "Error de registro" });
    const a = await reg({ ...nuevo, pagoId: randomUUID() });
    const b = await reg({ dni: "88888888" });
    await Promise.all([a,b].map(p => llamar("revisar", { pagoId: p.id, estado: "aprobado" })));
    await assert.rejects(llamar("revisar", { pagoId: a.id, estado: "aprobado" }), { code: "failed-precondition" });
    const datos = await llamar("detalle");
    await assert.rejects(llamar("verificar", { revision: campana.revision }), { code: "aborted" });
    assert.ok((await llamar("verificar", { revision: datos.campana.revision })).ok);
    assert.equal(datos.campana.centimos, 4300);
    assert.equal(datos.campana.pendientes, 0);
    assert.equal(datos.campana.tickets, 6);
    assert.deepEqual(datos.pagos.slice(1).map(p => p.desde).sort(), [1, 4]);
    await assert.rejects(llamar("cerrar", { revision: campana.revision }), { code: "aborted" });
    const premios = [{ nombre: "Bicicleta", cantidad: 1, proveedor: "Taller", costoCentimos: 9200, ventaCentimos: 15999 },
      { nombre: "Vale", cantidad: 1, costoCentimos: 0 }];
    await llamar("editar", { nombre: "Prueba local", revision: datos.campana.revision, premios });
    const editada = (await llamar("detalle")).campana;
    assert.deepEqual(editada.premios, premios);
    assert.deepEqual((await llamar("listar")).find(c => c.id === id).premios,
      [{ nombre: "Bicicleta", cantidad: 1 }, { nombre: "Vale", cantidad: 1 }]);
    await assert.rejects(llamar("editar", { nombre: "Prueba local", revision: editada.revision, premios: [] }),
      { code: "failed-precondition" });
    const cierre = { revision: editada.revision, modalidad: "digital", ganadores: 2 };
    await assert.rejects(llamar("cerrar", { ...cierre, revision: datos.campana.revision }), { code: "aborted" });
    await assert.rejects(llamar("cerrar", { ...cierre, ganadores: 1 }), { code: "invalid-argument" });
    const cierres = await Promise.allSettled([llamar("cerrar", cierre), llamar("cerrar", cierre)]);
    assert.equal(cierres.filter(r => r.status === "fulfilled").length, 1);
    const fin = (await llamar("detalle")).campana;
    assert.equal(new Set(fin.resultado.ganadores.map(g => g.dni)).size, 2);
    assert.deepEqual(fin.resultado.ganadores.map(g => g.premio), ["Bicicleta", "Vale"]);
    assert.deepEqual(fin.premios, premios);
    assert.equal(fin.centimos, 4300);
    for (const ganador of fin.resultado.ganadores) {
      assert.deepEqual(Object.keys(ganador).sort(), ["dni", "nombre", "premio", "ticket"]);
    }
    await assert.rejects(llamar("editar", { nombre: "Prueba local", premios: [], revision: fin.revision }), { code: "failed-precondition" });
    await assert.rejects(reg({ aprobado: true }), { code: "failed-precondition" });
    assert.equal((await db.doc("sorteos/" + id).get()).exists, false);
    await t.test("Portal privado por defecto, cierre y consultas limitadas al titular", async () => {
      const consulta = require("../index").consultarSorteoManual;
      const anonimo = { rawRequest: { ip: randomUUID() } };
      const ver = (accion, otros = {}) => consulta.run({ id, accion, dni: base.dni, ...otros }, anonimo);
      const emitir = () => llamar("codigo", { dni: base.dni, celular: base.celular });
      const publicar = async activo => llamar("portal", { activo, revision: (await llamar("detalle")).campana.revision });
      assert(!(await ver("sorteos")).some(c => c.id === id));
      await assert.rejects(ver("estado"), { code: "not-found" });
      await assert.rejects(emitir(), { code: "not-found" });
      await assert.rejects(ver("codigo"), { code: "invalid-argument" });
      await assert.rejects(servicio.run({ id, accion: "portal", activo: true }, {}), { code: "unauthenticated" });
      await publicar(true);
      const publico = (await ver("sorteos")).find(c => c.id === id);
      assert.deepEqual(Object.keys(publico).sort(), ["estado", "fecha", "id", "nombre", "premios"]);
      assert.deepEqual(publico.premios[0], { nombre: "Bicicleta", cantidad: 1 });
      await assert.rejects(ver("estado", { dni: "123" }), { code: "invalid-argument" });
      assert.deepEqual(await ver("estado", { dni: "00000000" }), { estado: "sin_registro", tickets: 0 });
      assert.deepEqual(await ver("estado"), { estado: "inscrito", tickets: 3 });
      await assert.rejects(ver("ficha"), { code: "permission-denied" });
      const anterior = await emitir();
      const { codigo } = await emitir();
      await assert.rejects(ver("ficha", anterior), { code: "permission-denied" });
      await assert.rejects(ver("ficha", { dni: "88888888", codigo }), { code: "permission-denied" });
      const privado = await ver("ficha", { codigo });
      assert.equal(privado.nombre, base.nombre);
      assert.equal(privado.pagos.length, 2);
      assert.equal(privado.ganador.ticket, fin.resultado.ganadores.find(g => g.dni === base.dni).ticket);
      assert.doesNotMatch(JSON.stringify(privado), /registradoPor|revisadoPor|cerradoPor|huella|archivo|proveedor|motivo|hash|88888888/);
      await assert.rejects(ver("comprobante", { pagoId: b.id, codigo }), { code: "permission-denied" });
      assert.equal((await ver("comprobante", { pagoId: a.id, codigo })).base64, png);
      await publicar(false);
      await assert.rejects(ver("ficha", { codigo }), { code: "not-found" });
      await publicar(true);
      await assert.rejects(ver("ficha", { codigo }), { code: "permission-denied" });
      const expira = await emitir();
      await db.doc("sorteos_manuales/" + id + "/personas/" + base.dni).update({ "consulta.vence": 1 });
      await assert.rejects(ver("ficha", expira), { code: "permission-denied" });
      await publicar(false);
      assert.deepEqual((await llamar("detalle")).campana.resultado, fin.resultado);
    });
    await t.test("La consulta por nombre, celular y operación conserva la privacidad y la ficha del DNI", async () => {
      const prueba = randomUUID(), anonimo = { rawRequest: { ip: randomUUID() } };
      const consultar = (accion, dato) => require("../index").consultarSorteoManual.run({ id: prueba, accion, ...dato }, anonimo);
      const buscar = dato => consultar("estado", dato);
      const buscarPor = [{ nombre: " MARIA   diaz " }, { celular: "+51 (999) 000-111" }, { operacion: "ab00123" }];
      await llamar("crear", { id: prueba, nombre: "Búsquedas de prueba" });
      const pago = await reg({ id: prueba, metodo: "Yape", operacion: "AB-00.123", base64: png });
      for (const dato of buscarPor) await assert.rejects(buscar(dato), { code: "not-found" });
      await llamar("portal", { id: prueba, activo: true, revision: 2 });
      for (const dato of buscarPor) assert.deepEqual(await buscar(dato), { estado: "pendiente", tickets: 0 });
      await llamar("revisar", { id: prueba, pagoId: pago.id, estado: "aprobado" });
      await reg({ id: prueba, operacion: "00112233", cantidad: 2, aprobado: true });
      const { codigo } = await llamar("codigo", { id: prueba, dni: base.dni, celular: base.celular });
      const ficha = await consultar("ficha", { dni: base.dni, codigo });
      for (const dato of buscarPor) {
        assert.deepEqual(await buscar(dato), { estado: "inscrito", tickets: 5 });
        await assert.rejects(consultar("ficha", dato), { code: "permission-denied" });
        assert.deepEqual(await consultar("ficha", { ...dato, codigo }), ficha);
        assert.equal((await consultar("comprobante", { ...dato, codigo, pagoId: pago.id })).base64, png);
      }
      for (const dato of [{ nombre: "María" }, { celular: "900000000" }, { operacion: "00123" }]) {
        assert.deepEqual(await buscar(dato), { estado: "sin_registro", tickets: 0 });
      }
      for (const dato of [{}, { nombre: "  " }, { celular: "12345678" }, { operacion: "----" }, { nombre: {} },
        { nombre: "a".repeat(101) }, { dni: base.dni, celular: base.celular }]) {
        await assert.rejects(buscar(dato), { code: "invalid-argument" });
      }
      const segundo = await reg({ id: prueba, dni: "77777777", nombre: "Maria Diaz", operacion: "AB00123" });
      for (const dato of buscarPor) assert.deepEqual(await buscar(dato), { estado: "ambiguo", tickets: 0 });
      await assert.rejects(consultar("ficha", { ...buscarPor[0], codigo }), { code: "permission-denied" });
      assert.deepEqual(await buscar({ dni: base.dni }), { estado: "inscrito", tickets: 5 });
      await llamar("revisar", { id: prueba, pagoId: segundo.id, estado: "rechazado", motivo: "Prueba" });
      for (const dato of buscarPor) assert.deepEqual(await buscar(dato), { estado: "inscrito", tickets: 5 });
      const otro = await reg({ id: prueba, dni: "00110011", nombre: "Otro titular", celular: "900000002", operacion: "00009999" });
      assert.deepEqual(await buscar({ operacion: "00009999" }), { estado: "pendiente", tickets: 0 });
      assert.deepEqual(await buscar({ dni: "00009999" }), { estado: "sin_registro", tickets: 0 });
      await assert.rejects(consultar("comprobante", { operacion: "00009999", codigo, pagoId: pago.id }), { code: "permission-denied" });
      await llamar("revisar", { id: prueba, pagoId: otro.id, estado: "rechazado", motivo: "No válido" });
      assert.deepEqual(await buscar({ operacion: "00009999" }), { estado: "sin_registro", tickets: 0 });
      const detalle = await llamar("detalle", { id: prueba });
      await llamar("portal", { id: prueba, activo: false, revision: detalle.campana.revision });
    });
    await t.test("Los datos de búsqueda de un sorteo no abren otro y el nombre original sirve en altas anteriores", async () => {
      const uno = randomUUID(), dos = randomUUID();
      const ctxPublico = { rawRequest: { ip: randomUUID() } };
      const ver = (id, dato, accion = "estado") => require("../index").consultarSorteoManual.run({ id, accion, ...dato }, ctxPublico);
      for (const id of [uno, dos]) {
        await llamar("crear", { id, nombre: "Consulta por campaña" });
        await llamar("portal", { id, activo: true, revision: 1 });
      }
      try {
        const operacion = "00004567";
        await reg({ id: uno, operacion, aprobado: true });
        const { codigo } = await llamar("codigo", { id: uno, dni: base.dni, celular: base.celular });
        const titular = db.doc("sorteos_manuales/" + uno + "/personas/" + base.dni);
        await titular.update({ nombreClave: admin.firestore.FieldValue.delete() });
        for (const dato of [{ nombre: base.nombre }, { celular: "51999000111" }, { operacion }]) {
          assert.deepEqual(await ver(uno, dato), { estado: "inscrito", tickets: 3 });
          assert.deepEqual(await ver(dos, dato), { estado: "sin_registro", tickets: 0 });
          await assert.rejects(ver(dos, { ...dato, codigo }, "ficha"), { code: "permission-denied" });
        }
        await reg({ id: uno, aprobado: true });
        assert.equal((await ver(uno, { nombre: "maria diaz", codigo }, "ficha")).pagos.length, 2);
      } finally {
        for (const id of [uno, dos]) {
          const { campana } = await llamar("detalle", { id });
          await llamar("portal", { id, activo: false, revision: campana.revision });
        }
      }
    });
    await t.test("La consulta distingue pendientes, conserva la clave al sumar pagos y limita intentos", async () => {
      const otro = randomUUID();
      const consulta = require("../index").consultarSorteoManual;
      const anonimo = { rawRequest: { ip: randomUUID() } };
      const ver = (accion, otros = {}) => consulta.run({ id: otro, accion, dni: base.dni, ...otros }, anonimo);
      await llamar("crear", { id: otro, nombre: "Prueba de consulta" });
      await llamar("portal", { id: otro, activo: true, revision: 1 });
      const pendiente = await reg({ id: otro });
      assert.deepEqual(await ver("estado"), { estado: "pendiente", tickets: 0 });
      const { codigo } = await llamar("codigo", { id: otro, dni: base.dni, celular: base.celular });
      await reg({ id: otro, aprobado: true, nombre: "Maria Diaz" });
      assert.deepEqual(await ver("estado"), { estado: "inscrito", tickets: 3 });
      assert.equal((await ver("ficha", { codigo })).pagos[0].id, pendiente.id);
      await llamar("portal", { id, activo: true, revision: (await llamar("detalle")).campana.revision });
      const otroCodigo = await llamar("codigo", { id, dni: base.dni, celular: base.celular });
      assert.notEqual(otroCodigo.codigo, codigo);
      await assert.rejects(ver("ficha", { id, codigo }), { code: "permission-denied" });
      await llamar("portal", { id, activo: false, revision: (await llamar("detalle")).campana.revision });
      for (let n = 0; n < 10; n++) await assert.rejects(ver("ficha", { codigo: "errado" }), { code: "permission-denied" });
      await assert.rejects(ver("ficha", { codigo }), { code: "resource-exhausted" });
      await llamar("portal", { id: otro, activo: false, revision: 4 });
    });
  } finally {
    await admin.app().delete();
  }
});
