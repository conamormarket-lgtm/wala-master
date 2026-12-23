import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft, ArrowRight, CalendarDays, ChevronLeft, ChevronRight, CircleDollarSign,
  Clock3, FileText, Globe, KeyRound, Pencil, Plus, Printer, RefreshCw, Search, Ticket, Trophy, Users,
} from 'lucide-react';
import { useAuth } from '../../../contexts/AuthContext';
import { puedeVer } from '../../../componentes/kit/adaptadoresAdmin';
import { llamar, leerArchivo } from './api';
import { CodigoConsulta, Portal } from './Portal';
import { Campana, DetallePago, Dialogo, Finalizar, Registro, Salida } from './Formularios';
import { calendario, dinero, fecha, filtrar, filtrosVacios, incorporar, leerDetalle, metodos, numero, puestos, rango, resumen, rotuloPremios, totalPremios } from './modelo.mjs';
import s from './Sorteos.module.css';

const ruta = '/admin/sorteos-manuales';
const tamano = 25;

function Estado({ valor }) {
  return <span className={s.estado + ' ' + s[valor]}>{valor}</span>;
}

function Campanas({ lista, abrir }) {
  return <>
    <div className={s.cabecera}>
      <div><h1>Sorteos manuales</h1><p>Registra pagos, emite tickets y consulta los resultados de cada sorteo.</p></div>
      <button className={s.principal} onClick={() => abrir('crear')}><Plus size={18} /> Nuevo sorteo</button>
    </div>
    {!lista.length ? <div className={s.vacio}>
      <Ticket size={38} /><h2>Crea tu primer sorteo</h2>
      <p>Los participantes solo necesitan sus datos y un comprobante de pago.</p>
      <button onClick={() => abrir('crear')}>Crear sorteo</button>
    </div> : <div className={s.lista}>
      {lista.map(c => <Link key={c.id} to={ruta + '/' + c.id} className={s.campana}>
        <div className={s.linea}><Estado valor={c.estado} /><span><CalendarDays size={15} /> {calendario(c.fecha)}</span></div>
        <div><h2>{c.nombre}</h2><p>{rotuloPremios(c)}</p></div>
        <div className={s.linea}><strong>{dinero(c.centimos)}</strong><span>{c.tickets} tickets</span></div>
        <div className={s.linea}><span>{c.pendientes ? c.pendientes + ' por revisar' : c.registros + ' pagos registrados'}</span>
          <b>Ver sorteo <ArrowRight size={16} /></b></div>
      </Link>)}
    </div>}
  </>;
}

function Indicadores({ totales }) {
  const datos = [
    [Users, 'Participantes', totales.personas.length, totales.elegibles + ' con tickets'],
    [Ticket, 'Tickets emitidos', totales.tickets, 'Una opción por ticket'],
    [CircleDollarSign, 'Recaudación', dinero(totales.centimos), 'Pagos aprobados'],
    [Clock3, 'Pagos pendientes', totales.pendientes, dinero(totales.porValidar) + ' por revisar'],
  ];
  return <div className={s.metricas}>
    {datos.map(([Icono, nombre, valor, detalle]) => <div key={nombre}>
      <span><Icono size={17} />{nombre}</span><strong>{valor}</strong><small>{detalle}</small>
    </div>)}
  </div>;
}

function PreciosPremios({ premios }) {
  if (!premios?.some(p => p.costoCentimos != null || p.ventaCentimos != null || p.proveedor)) return null;
  const precio = valor => valor == null ? '—' : dinero(valor);
  const costo = totalPremios(premios, 'costoCentimos');
  const venta = totalPremios(premios, 'ventaCentimos');
  return <details className={s.ordenPremios}>
    <summary>Precios y proveedores</summary>
    <div className={s.detallePrecios}>
      {premios.map((p, i) => <div className={s.fichaPrecio} key={i}>
        <div><b>{p.nombre} × {p.cantidad}</b><small>Proveedor · {p.proveedor || 'Sin registrar'}</small></div>
        <div><small>Costo unitario</small>{precio(p.costoCentimos)}</div>
        <div><small>Venta unitaria</small>{precio(p.ventaCentimos)}</div>
      </div>)}
    </div>
    <div className={s.totalesPremios}>
      <span>Costo total <strong>{costo == null ? 'Por completar' : dinero(costo)}</strong></span>
      <span>Valor total de venta <strong>{venta == null ? 'Por completar' : dinero(venta)}</strong></span>
    </div>
  </details>;
}

function Ganadores({ campana }) {
  const resultado = campana.resultado;
  if (!resultado) return null;
  return <section className={s.ganadores}>
    <h2><Trophy size={20} /> Ganadores del sorteo {resultado.modalidad === 'digital' ? 'digital' : 'físico'}</h2>
    <ol>{resultado.ganadores.map(g => <li key={g.dni}>
      {(g.premio || campana.premio) && <><strong>{g.premio || campana.premio}</strong> · </>}
      {g.nombre} · Ticket #{numero(g.ticket)} · DNI {g.dni}</li>)}</ol>
    <details><summary>Datos del cierre</summary>
      <p>{fecha(campana.cerrado)} · {campana.cerradoPor.correo}</p>
      <p>Huella de la lista · {resultado.huella}</p>
      {resultado.semilla && <p>Semilla · {resultado.semilla}</p>}
    </details>
  </section>;
}

function Filtros({ filtros, cambiar, hayFiltros }) {
  const campo = key => ({ value: filtros[key], onChange: e => cambiar({ ...filtros, [key]: e.target.value }) });
  return <div className={s.filtros}>
    <label className={s.buscar}><span><Search size={15} /> Buscar</span>
      <input type="search" {...campo('buscar')} placeholder="Nombre, DNI, celular, operación o #ticket" /></label>
    <label>Desde<input type="date" max={filtros.hasta} {...campo('desde')} /></label>
    <label>Hasta<input type="date" min={filtros.desde} {...campo('hasta')} /></label>
    <label>Método<select {...campo('metodo')}><option value="">Todos</option>
      {metodos.map(m => <option key={m}>{m}</option>)}</select></label>
    <label>Pago<select {...campo('estado')}><option value="">Todos</option>
      <option value="pendiente">Pendiente</option><option value="aprobado">Aprobado</option>
      <option value="rechazado">Rechazado</option></select></label>
    {hayFiltros && <button onClick={() => cambiar(filtrosVacios)}>Limpiar</button>}
  </div>;
}

function Recaudacion({ datos }) {
  return <>
    <div className={s.tabla}><table>
      <thead><tr><th>Método de pago</th><th>Pagos aprobados</th><th>Tickets</th><th>Recaudado</th></tr></thead>
      <tbody>{datos.medios.map(m => <tr key={m.metodo}><td>{m.metodo}</td><td>{m.pagos}</td>
        <td>{m.tickets}</td><td>{dinero(m.centimos)}</td></tr>)}</tbody>
      <tfoot><tr><th>Total</th><td>{datos.medios.reduce((n, m) => n + m.pagos, 0)}</td>
        <td>{datos.tickets}</td><td>{dinero(datos.centimos)}</td></tr></tfoot>
    </table></div>
    <p className={s.pie}>{datos.pendientes} pendientes por {dinero(datos.porValidar)} · {datos.rechazados} rechazados</p>
  </>;
}

function Tabla({ personas, lista, abrir, pagina, setPagina }) {
  const inicio = pagina * tamano;
  if (!lista.length) return <div className={s.sinFilas}>Sin resultados para esta vista.</div>;
  return <>
    <div className={s.tabla}><table className={s.registros}>
      <thead><tr><th>{personas ? 'Participante' : 'Pago'}</th><th>Registro</th>
        <th>{personas ? 'Celular' : 'Método'}</th><th>{personas ? 'Aprobado' : 'Monto'}</th>
        <th>Tickets</th><th>Estado</th><th>Detalle</th></tr></thead>
      <tbody>{lista.slice(inicio, inicio + tamano).map(p => <tr key={p.id || p.dni}>
        <td><strong>{p.nombre}</strong><small>DNI {p.dni}</small></td>
        <td>{fecha(p.creado)}</td>
        <td>{personas ? p.celular : <>{p.metodo}<small>{p.operacion}</small></>}</td>
        <td>{dinero(p.centimos)}</td>
        <td data-tipo={personas ? 'Tickets' : 'Ticket(s)'}>{personas ? p.tickets : p.desde ? rango(p) : p.cantidad + ' solicitados'}</td>
        <td><Estado valor={personas ? p.pendientes ? 'pendiente' : 'aprobado' : p.estado} /></td>
        <td><button onClick={() => abrir(personas ? 'persona' : 'pago', p)}>
          <FileText size={15} />{personas ? 'Ver pagos' : p.tipo ? 'Comprobante' : 'Ver pago'}
        </button></td>
      </tr>)}</tbody>
    </table></div>
    <div className={s.pie}>
      {inicio + 1}–{Math.min(inicio + tamano, lista.length)} de {lista.length}
      <div className={s.acciones}>
        <button aria-label="Anterior" disabled={!pagina} onClick={() => setPagina(pagina - 1)}><ChevronLeft size={16} /></button>
        <button aria-label="Siguiente" disabled={inicio + tamano >= lista.length} onClick={() => setPagina(pagina + 1)}><ChevronRight size={16} /></button>
      </div>
    </div>
  </>;
}

function Persona({ persona, pagos, abrir, abierto, portalActivo }) {
  return <div className={s.ficha}>
    <h3>{persona.nombre}</h3>
    <p>DNI {persona.dni} · Cel. {persona.celular}</p>
    {portalActivo && <button onClick={() => abrir('codigo', persona)}><KeyRound size={16} /> Código de consulta</button>}
    <h3>Historial completo</h3>
    {pagos.filter(p => p.dni === persona.dni).map(p => <button key={p.id} className={s.movimiento} onClick={() => abrir('pago', p)}>
      <span>{dinero(p.centimos)} · {p.metodo}<small>{fecha(p.creado)} · Tickets {rango(p)}</small></span>
      <Estado valor={p.estado} /><ChevronRight size={16} />
    </button>)}
    {abierto && <button onClick={() => abrir('registrar', persona)}><Plus size={16} /> Agregar pago</button>}
  </div>;
}

const titulos = { crear: 'Nuevo sorteo', editar: 'Editar sorteo', persona: 'Participante', pago: 'Detalle del pago',
  registrar: 'Registrar participante', cerrar: 'Finalizar sorteo', salida: 'Imprimir y exportar',
  portal: 'Portal público', codigo: 'Código de consulta' };

function Panel({ id }) {
  const navegar = useNavigate();
  const [datos, setDatos] = useState(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  const [mensaje, setMensaje] = useState('');
  const [ocupado, setOcupado] = useState(false);
  const [modal, setModal] = useState({});
  const [vista, setVista] = useState('Participantes');
  const [pagina, setPagina] = useState(0);
  const [filtros, setFiltros] = useState(filtrosVacios);
  const { campana, pagos } = datos || {};
  const todos = useMemo(() => resumen(pagos || []), [pagos]);
  const visibles = useMemo(() => filtrar(pagos || [], filtros), [pagos, filtros]);
  const totales = useMemo(() => resumen(visibles), [visibles]);
  const hayFiltros = Object.values(filtros).some(Boolean);

  useEffect(() => {
    let vigente = true;
    const cargar = () => id ? leerDetalle(llamar, id) : llamar('listar');
    cargar().then(result => { if (vigente) setDatos(result); })
      .catch(e => { if (vigente) setError(e.message || 'No se pudo cargar la información.'); });
    return () => { vigente = false; };
  }, [id, version]);

  function abrir(tipo, objeto) {
    setError('');
    setMensaje('');
    setModal({ tipo, objeto });
  }
  function actualizar() {
    setDatos(null);
    setError('');
    setPagina(0);
    setVersion(v => v + 1);
  }
  async function ejecutar(fn) {
    if (ocupado) return;
    setOcupado(true);
    setError('');
    try { await fn(); }
    catch (e) { setError(e.message || 'No se pudo completar la operación.'); }
    finally { setOcupado(false); }
  }
  function guardar(accion, params, archivo) {
    ejecutar(async () => {
      const result = await llamar(accion, archivo ? { ...params, base64: await leerArchivo(archivo) } : params);
      abrir();
      if (accion === 'crear') return navegar(ruta + '/' + result.id);
      if (accion === 'registrar') {
        setVista('Pagos');
        setFiltros(filtrosVacios);
        setMensaje(result.estado === 'aprobado' ? 'Pago aprobado y tickets emitidos.' : 'Pago registrado. Queda pendiente de revisión.');
      } else if (accion === 'revisar') setMensaje('Pago ' + result.estado + '.');
      else if (accion === 'editar') setMensaje('Cambios guardados.');
      else if (accion === 'portal') {
        if (result.activo) abrir('portal');
        setMensaje(result.activo ? 'Consulta pública activada.' : 'Consulta pública desactivada.');
      }
      const actualizados = incorporar(datos, result);
      if (actualizados) {
        setDatos(actualizados);
        setPagina(0);
      } else actualizar();
    });
  }

  if (!datos) return <div className={s.modulo}>
    {id && <Link to={ruta}>Volver a sorteos manuales</Link>}
    {error ? <><p role="alert" className={s.error}>{error}</p><button onClick={actualizar}>Reintentar</button></> :
      <p role="status">Cargando sorteos manuales…</p>}
  </div>;
  const abierto = campana?.estado === 'abierto';
  const numeroPremios = campana ? puestos(campana).length : 0;
  const faltan = numeroPremios > todos.elegibles;
  const personas = vista === 'Participantes';
  const { tipo, objeto } = modal;
  return <div className={s.modulo}>
    {!id ? <Campanas lista={datos} abrir={abrir} /> : <>
      <div className={s.linea}>
        <Link to={ruta}><ArrowLeft size={15} /> Sorteos manuales</Link>
        <button onClick={actualizar}><RefreshCw size={15} /> Actualizar</button>
      </div>
      <div className={s.cabecera}>
        <div><div className={s.acciones}><h1>{campana.nombre}</h1><Estado valor={campana.estado} />
          {abierto && <button aria-label="Editar sorteo" onClick={() => abrir('editar')}><Pencil size={15} /></button>}
        </div><p>{calendario(campana.fecha)} {campana.premio && ' · ' + rotuloPremios(campana)}</p></div>
        <div className={s.acciones}>
          <button onClick={() => abrir('portal')}><Globe size={17} /> Portal público{campana.portalActivo ? ' · Activo' : ''}</button>
          <button onClick={() => abrir('salida')} disabled={!pagos.length}><Printer size={17} /> Imprimir y exportar</button>
          {abierto && <button className={s.principal} onClick={() => abrir('registrar')}><Plus size={17} /> Registrar participante</button>}
        </div>
      </div>
      {mensaje && <p role="status" className={s.exito}>{mensaje}</p>}
      {abierto && numeroPremios > 1 && <details className={s.ordenPremios} open={campana.premios.length <= 5}>
        <summary>Orden de entrega · {numeroPremios} ganadores</summary>
        <ol>{campana.premios.map((p, i) => <li key={i}>{p.nombre} <strong>× {p.cantidad}</strong></li>)}</ol>
      </details>}
      <PreciosPremios premios={campana.premios} />
      <Ganadores campana={campana} />
      <Indicadores totales={todos} />
      <div className={s.panel}>
        <div className={s.tabs}>
          {['Participantes', 'Pagos', 'Recaudación'].map(v => <button key={v} aria-pressed={vista === v}
            onClick={() => { setVista(v); setPagina(0); }}>{v}</button>)}
        </div>
        <Filtros filtros={filtros} hayFiltros={hayFiltros} cambiar={f => {
          setFiltros(f); setPagina(0);
          if (f.estado === 'rechazado' && personas) setVista('Pagos');
        }} />
        {hayFiltros && <p className={s.filtroInfo}>En la selección · {totales.personas.length} {totales.personas.length === 1 ? 'participante' : 'participantes'} · {totales.tickets} {totales.tickets === 1 ? 'ticket' : 'tickets'} · {dinero(totales.centimos)}</p>}
        {vista === 'Recaudación' ? <Recaudacion datos={totales} /> :
          <Tabla personas={personas} lista={personas ? [...totales.personas].reverse() : [...visibles].reverse()}
            pagina={pagina} setPagina={setPagina} abrir={abrir} />}
      </div>
      {abierto && <div className={s.cierre}>
        <div><h2>Resultado del sorteo</h2><p>{campana.pendientes ? 'Revisa los pagos pendientes antes de finalizar.' :
          faltan ? 'Necesitas ' + numeroPremios + ' personas con tickets aprobados para entregar todos los premios. Hay ' + todos.elegibles + '.' :
          'Elige ganadores al azar o registra los tickets extraídos del ánfora.'}</p></div>
        <button disabled={!!campana.pendientes || !campana.tickets || faltan} onClick={() => abrir('cerrar')}>
          <Trophy size={17} /> Finalizar sorteo</button>
      </div>}
    </>}
    {tipo && <Dialogo key={tipo} titulo={titulos[tipo]} ocupado={ocupado} cerrar={() => abrir()} error={error}>
      {['crear', 'editar'].includes(tipo) && <Campana actual={campana} guardar={guardar} />}
      {tipo === 'registrar' && <Registro campana={campana} personas={todos.personas} guardar={guardar} inicial={objeto} />}
      {tipo === 'portal' && <Portal campana={campana} guardar={guardar} />}
      {tipo === 'codigo' && <CodigoConsulta campana={campana} persona={objeto} ejecutar={ejecutar} />}
      {tipo === 'persona' && <Persona persona={objeto} pagos={pagos} abierto={abierto} abrir={abrir} portalActivo={campana.portalActivo} />}
      {tipo === 'pago' && <DetallePago campana={campana} pago={objeto} guardar={guardar} />}
      {tipo === 'cerrar' && <Finalizar campana={campana} totales={todos} guardar={guardar} />}
      {tipo === 'salida' && <Salida campana={campana} pagos={pagos} visibles={visibles} hayFiltros={hayFiltros} ejecutar={ejecutar} />}
    </Dialogo>}
  </div>;
}

export default function SorteosManuales() {
  const { id } = useParams();
  const { adminPermissions, user } = useAuth();
  if (!puedeVer({ permiso: ['clientes', 'campanas'], todos: true }, adminPermissions)) {
    return <p>Necesitas los permisos de Campañas y Datos de clientes para acceder a los sorteos manuales.</p>;
  }
  return <Panel key={(user?.uid || '') + ':' + (id || '')} id={id} />;
}
