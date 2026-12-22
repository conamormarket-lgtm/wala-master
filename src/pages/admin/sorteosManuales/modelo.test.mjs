import test from 'node:test';
import assert from 'node:assert/strict';
import { dia, editarPremio, filtrar, filtrosVacios, guardarPremio, incorporar, leerDetalle, listado, patronPrecio, puestos, resumen, rotuloPremios, totalPremios } from './modelo.mjs';
import { excel, pdf } from './exportar.mjs';

const pago = { creado: Date.parse('2026-12-02T04:59:59Z'), nombre: 'Mónica Pérez', dni: '00123456',
  celular: '999888777', metodo: 'Yape', operacion: '05512', registradoPor: { correo: 'admin@demo.test' },
  centimos: 2510, cantidad: 2, estado: 'aprobado', desde: 1, hasta: 2, numero: 1 };
const pagos = [
  pago, { ...pago, creado: pago.creado + 1000, metodo: 'Plin', desde: 3, hasta: 4, numero: 2 },
  { ...pago, estado: 'rechazado', dni: '00000000', desde: null, hasta: null, numero: 3 },
  { ...pago, estado: 'pendiente', dni: '11111111', desde: null, hasta: null, numero: 4 },
];

test('Consolida por DNI y contabiliza únicamente montos y tickets aprobados', () => {
  const datos = resumen(pagos);
  assert.equal(datos.personas.length, 2);
  assert.equal(datos.elegibles, 1);
  assert.equal(datos.tickets, 4);
  assert.equal(datos.centimos, 5020);
  assert.equal(datos.porValidar, 2510);
  assert.equal(datos.rechazados, 1);
  assert.equal(listado(pagos, 'participantes').filas.length, 2);
  assert.equal(listado(pagos, 'pagos').filas.length, 4);
  assert.deepEqual(listado(pagos, 'tickets').filas.map(r => r[0]), ['0001', '0002', '0003', '0004']);
  assert.deepEqual(listado(pagos, 'recaudacion').filas.at(-1), ['Total', 2, 4, 50.2]);
});

test('Filtra acentos, DNI, operación, ticket y fecha de Lima con extremos inclusivos', () => {
  assert.equal(dia(pago.creado), '2026-12-01');
  for (const buscar of ['monica', '00123456', '888777', '05512', '#0002', 'admin@demo']) {
    assert.equal(filtrar(pagos, { ...filtrosVacios, buscar, metodo: 'Yape', estado: 'aprobado' }).length, 1);
  }
  assert.deepEqual(filtrar(pagos, { ...filtrosVacios, desde: '2026-12-02', hasta: '2026-12-02' }), [pagos[1]]);
});

test('Padrón de más de 600 registros sin cortes, con alerta ante una página faltante', async () => {
  const lista = Array.from({ length: 621 }, (_, i) => ({ ...pago, numero: i + 1, dni: String(10000000 + i) }));
  const simular = async (accion, { cursor, revision }) => {
    assert.equal(accion, 'detalle');
    if (cursor) assert.equal(revision, 622);
    return { campana: { registros: lista.length, revision: 622 }, pagos: lista.slice(cursor, cursor + 300) };
  };
  const result = await leerDetalle(simular, 'sorteo');
  assert.equal(listado(result.pagos, 'participantes').filas.length, 621);
  await assert.rejects(leerDetalle(async () => ({ campana: { registros: 2 }, pagos: [] })), /incompleta/);
});

test('Incorpora registros consecutivos y pide recargar si otro operador hizo cambios', () => {
  const datos = { campana: { revision: 1 }, pagos: [] };
  const pendiente = incorporar(datos, { revision: 2, pago: { ...pago, estado: 'pendiente' } });
  assert.equal(pendiente.campana.pendientes, 1);
  const revisado = incorporar(pendiente, { revision: 3, pago });
  assert.equal(revisado.campana.tickets, 2);
  assert.equal(revisado.campana.pendientes, 0);
  assert.equal(revisado.pagos.length, 1);
  assert.equal(incorporar(datos, { revision: 3, pago }), null);
});

test('Los precios admiten coma o punto, distinguen cero y vacío y se suman por cantidad', () => {
  const patron = new RegExp('^' + patronPrecio + '$');
  for (const v of ['0', '0,00', '0.01', '999999.99', '12,5']) assert.ok(patron.test(v));
  for (const v of ['-1', '12.512', '1.200,00', '1000000', '1e2']) assert.ok(!patron.test(v));
  const sinPrecios = editarPremio({ nombre: 'Vale', cantidad: 2 });
  assert.equal(sinPrecios.costo, '');
  assert.equal(guardarPremio(sinPrecios).ventaCentimos, null);
  const vale = guardarPremio({ ...sinPrecios, costo: '0', venta: '19,9', proveedor: '  Tienda ' });
  assert.deepEqual(vale, { nombre: 'Vale', cantidad: 2, costoCentimos: 0, ventaCentimos: 1990, proveedor: 'Tienda' });
  assert.equal(editarPremio(vale).costo, '0.00');
  assert.deepEqual(guardarPremio(editarPremio(vale)), vale);
  const kit = guardarPremio({ ...sinPrecios, nombre: 'Kit', costo: '10.29' });
  assert.equal(totalPremios([kit, vale], 'costoCentimos'), 2058);
  assert.equal(totalPremios([kit, vale], 'ventaCentimos'), null);
  assert.equal(totalPremios([vale], 'ventaCentimos'), 3980);
});

test('Los puestos y la exportación conservan el premio de cada ganador y el formato anterior', async () => {
  const premios = [{ nombre: 'Bici', cantidad: 1 }, { nombre: 'Vale', cantidad: 2, proveedor: 'Privado', costoCentimos: 1234, ventaCentimos: 5678 }];
  const orden = puestos({ premios });
  assert.deepEqual(orden, ['Bici', 'Vale', 'Vale']);
  const ganadores = orden.map((premio, i) => ({ nombre: 'Persona ' + i, premio, dni: '0000000' + i, ticket: 3 - i }));
  const tabla = listado([], 'ganadores', { premios, resultado: { ganadores } });
  assert.deepEqual(tabla.filas[1], [2, 'Vale', 'Persona 1', '00000001', '0002']);
  assert.equal(tabla.filas.length, 3);
  const anterior = { premio: 'Radio', resultado: { ganadores: [{ nombre: 'Ana', dni: '00000001', ticket: 1 }] } };
  assert.equal(rotuloPremios(anterior), 'Radio');
  assert.equal(listado([], 'ganadores', anterior).filas[0][1], 'Radio');
  assert.equal(await (await excel(tabla, 'Ganadores')).slice(0, 2).text(), 'PK');
  assert.equal(await (await pdf(tabla, 'Ganadores', 'ganadores')).slice(0, 5).text(), '%PDF-');
});

test('Exportación real genera documentos XLSX y PDF', async () => {
  const tabla = listado(pagos, 'participantes');
  const libro = await excel(tabla, 'Prueba');
  assert.equal(await libro.slice(0, 2).text(), 'PK');
  for (const formato of ['participantes', 'pagos', 'recortables', 'tickets', 'recaudacion']) {
    const documento = await pdf(listado(pagos, formato), 'Sorteo de prueba', formato);
    assert.equal(await documento.slice(0, 5).text(), '%PDF-');
  }
});
