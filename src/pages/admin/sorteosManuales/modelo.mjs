export const metodos = ['Yape', 'Plin', 'Transferencia', 'Efectivo'];
export const filtrosVacios = { buscar: '', metodo: '', estado: '', desde: '', hasta: '' };
export const numero = n => String(n).padStart(4, '0');
const soles = new Intl.NumberFormat('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const dinero = n => 'S/ ' + soles.format(n / 100);
const zona = { timeZone: 'America/Lima' };
const local = new Intl.DateTimeFormat('es-PE', { ...zona, day: '2-digit', month: '2-digit',
  year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const iso = new Intl.DateTimeFormat('sv-SE', zona);
export const fecha = t => local.format(t);
export const dia = t => iso.format(t);
export const calendario = d => d ? d.split('-').reverse().join('/') : 'Sin fecha';
export const rango = p => !p.desde ? '—' : numero(p.desde) + (p.desde === p.hasta ? '' : '–' + numero(p.hasta));
export const normalizar = t => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

export function filtrar(pagos, filtros) {
  const { buscar, metodo, estado, desde, hasta } = filtros;
  const q = normalizar(buscar);
  const ticket = /^#?\d+$/.test(q) ? Number(q.replace('#', '')) : -1;
  return pagos.filter(p => {
    if ((metodo && p.metodo !== metodo) || (estado && p.estado !== estado)) return false;
    if ((desde && dia(p.creado) < desde) || (hasta && dia(p.creado) > hasta)) return false;
    return !q || (ticket >= p.desde && ticket <= p.hasta) ||
      normalizar([p.nombre, p.dni, p.celular, p.operacion, p.registradoPor.correo].join(' ')).includes(q);
  });
}

export function resumen(pagos) {
  const porDni = new Map();
  const medios = metodos.map(metodo => ({ metodo, centimos: 0, tickets: 0, pagos: 0 }));
  let tickets = 0, centimos = 0, pendientes = 0, rechazados = 0, porValidar = 0;
  for (const p of pagos) {
    if (p.estado === 'rechazado') { rechazados++; continue; }
    if (!porDni.has(p.dni)) porDni.set(p.dni, {
      dni: p.dni, nombre: p.nombre, celular: p.celular, creado: p.creado,
      tickets: 0, centimos: 0, pendientes: 0, pagos: [],
    });
    const persona = porDni.get(p.dni);
    persona.creado = Math.min(persona.creado, p.creado);
    persona.pagos.push(p);
    if (p.estado === 'pendiente') {
      pendientes++;
      porValidar += p.centimos;
      persona.pendientes++;
      continue;
    }
    const medio = medios.find(m => m.metodo === p.metodo);
    medio.pagos++;
    medio.tickets += p.cantidad;
    medio.centimos += p.centimos;
    persona.tickets += p.cantidad;
    persona.centimos += p.centimos;
    centimos += p.centimos;
    tickets += p.cantidad;
  }
  const personas = Array.from(porDni.values());
  return { personas, medios, tickets, centimos, pendientes, rechazados, porValidar,
    elegibles: personas.filter(p => p.tickets > 0).length };
}

// La paginación de la tabla nunca debe limitar el padrón, el buscador ni la impresión.
export async function leerDetalle(llamar, id) {
  const pagos = [];
  let campana;
  do {
    const pagina = await llamar('detalle', { id, cursor: pagos.length, revision: campana?.revision });
    campana = pagina.campana;
    if (pagina.pagos.some((p, i) => p.numero !== pagos.length + i + 1) ||
        (!pagina.pagos.length && pagos.length < campana.registros)) {
      throw new Error('La lista está incompleta. Vuelve a actualizar.');
    }
    pagos.push(...pagina.pagos);
  } while (pagos.length < campana.registros);
  return { campana, pagos };
}

// Una alta individual no debe volver a leer toda la campaña. Si hubo otro
// movimiento simultáneo o un reintento, se vuelve a consultar el estado completo.
export function incorporar({ campana, pagos }, { pago, revision }) {
  if (!pago || revision !== campana.revision + 1) return null;
  const indice = pago.numero - 1;
  if (indice > pagos.length || (indice < pagos.length && pagos[indice].id !== pago.id)) return null;
  const lista = pagos.slice();
  lista[indice] = pago;
  const { centimos, tickets, pendientes } = resumen(lista);
  return { pagos: lista, campana: { ...campana, revision, centimos, tickets, pendientes, registros: lista.length } };
}

export const patronPrecio = '[0-9]{1,6}([.,][0-9]{1,2})?';

function centimosDePrecio(valor) {
  if (!valor) return null;
  const [soles, fraccion = ''] = valor.split(/[.,]/);
  return Number(soles) * 100 + Number(fraccion.padEnd(2, '0'));
}

export function editarPremio(p = {}) {
  return {
    nombre: p.nombre || '', cantidad: p.cantidad ?? 1, proveedor: p.proveedor || '',
    costo: p.costoCentimos == null ? '' : (p.costoCentimos / 100).toFixed(2),
    venta: p.ventaCentimos == null ? '' : (p.ventaCentimos / 100).toFixed(2),
  };
}

export function guardarPremio(p) {
  return {
    nombre: p.nombre.trim(), cantidad: Number(p.cantidad), proveedor: p.proveedor.trim(),
    costoCentimos: centimosDePrecio(p.costo), ventaCentimos: centimosDePrecio(p.venta),
  };
}

export function totalPremios(premios, campo) {
  if (premios.some(p => p[campo] == null)) return null;
  return premios.reduce((suma, p) => suma + p[campo] * p.cantidad, 0);
}

export function puestos(campana) {
  return (campana.premios || []).flatMap(({ nombre, cantidad }) => Array(cantidad).fill(nombre));
}

export function rotuloPremios(campana) {
  const total = puestos(campana).length;
  return total > 1 ? total + ' premios · ' + campana.premios[0].nombre +
    (campana.premios.length > 1 ? ' y más' : '') : campana.premio || 'Sin premio especificado';
}

export const formatos = {
  participantes: 'Lista de participantes', tickets: 'Lista de tickets', recortables: 'Tickets recortables',
  pagos: 'Historial de pagos', recaudacion: 'Recaudación por método', ganadores: 'Ganadores y premios',
};

export function listado(pagos, formato, campana = {}) {
  if (formato === 'ganadores') return {
    columnas: ['Puesto', 'Premio', 'Ganador', 'DNI', 'Ticket'],
    filas: (campana.resultado?.ganadores || []).map((g, i) =>
      [i + 1, g.premio || campana.premio || 'Sin especificar', g.nombre, g.dni, numero(g.ticket)]),
  };
  const { personas, medios, centimos, tickets } = resumen(pagos);
  if (formato === 'participantes') return {
    columnas: ['N.º', 'Nombres y apellidos', 'DNI', 'Celular', 'Registro (Lima)', 'S/ aprobado', 'Tickets', 'Pendientes'],
    filas: personas.map((p, i) => [i + 1, p.nombre, p.dni, p.celular, fecha(p.creado), p.centimos / 100, p.tickets, p.pendientes]),
  };
  if (formato === 'pagos') return {
    columnas: ['N.º', 'Participante', 'DNI', 'Registro (Lima)', 'Método', 'Operación', 'S/', 'Cant.', 'Tickets', 'Estado', 'Registró', 'Revisó', 'Motivo'],
    filas: pagos.map(p => [p.numero, p.nombre, p.dni, fecha(p.creado), p.metodo, p.operacion, p.centimos / 100, p.cantidad,
      rango(p), p.estado, p.registradoPor.correo, p.revisadoPor?.correo || '', p.motivo || '']),
  };
  if (formato === 'recaudacion') return {
    columnas: ['Método de pago', 'Pagos aprobados', 'Tickets', 'Recaudación (S/)'],
    filas: [...medios.map(m => [m.metodo, m.pagos, m.tickets, m.centimos / 100]),
      ['Total', medios.reduce((n, m) => n + m.pagos, 0), tickets, centimos / 100]],
  };
  const filas = [];
  for (const p of pagos.filter(p => p.estado === 'aprobado').sort((a, b) => a.desde - b.desde)) {
    for (let t = p.desde; t <= p.hasta; t++) filas.push([numero(t), p.nombre, p.dni, p.celular]);
  }
  return { columnas: ['Ticket', 'Participante', 'DNI', 'Celular'], filas };
}
