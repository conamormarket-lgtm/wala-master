import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { getFunctions, httpsCallable } from 'firebase/functions';
import {
  ArrowLeft, ArrowRight, CalendarDays, CheckCircle2, Clock3, Download, FileText, IdCard,
  LockKeyhole, Search, ShieldCheck, Ticket, Trophy, X,
} from 'lucide-react';
import app from '../services/firebase/config';
import Boton from '../componentes/kit/Boton';
import { Campo } from '../componentes/kit/Formulario';
import { Etiqueta } from '../componentes/kit/Etiquetas';
import { EstadoVacio } from '../componentes/kit/Feedback';
import { Destello, Puntos, Sello, Trazo } from '../componentes/kit/Marca';
import { IconoWala } from '../componentes/kit/IconosWala';
import { CARAS_KAPI_MINI } from '../componentes/kit/piezas/Flotantes';
import { calendario, dinero, fecha, numero, rango } from './admin/sorteosManuales/modelo.mjs';
import s from './MiSorteo.module.css';

const consultar = async (accion, datos = {}) =>
  (await httpsCallable(getFunctions(app), 'consultarSorteoManual')({ accion, ...datos })).data;

function mensaje(error) {
  return ['functions/permission-denied', 'functions/resource-exhausted', 'functions/not-found',
    'functions/invalid-argument'].includes(error.code) ? error.message :
    'No pudimos completar la consulta. Revisa tu conexión e inténtalo de nuevo.';
}

function Campana({ campana, otras }) {
  const abierta = campana.estado === 'abierto';
  return <aside className={s.campana}>
    <div className={s.portada}>
      <div className={s.ilustracion} aria-hidden="true">
        <Puntos className={s.puntos} />
        <Destello className={s.estrella} /><Destello className={s.destello} />
        <img src={CARAS_KAPI_MINI.feliz} alt="" width="132" height="132" />
        <IconoWala nombre="regalo" tamano={56} girar={12} className={s.regalo} />
      </div>
      <div className={s.tituloCampana}>
        <Etiqueta punto tono={abierta ? 'violeta' : 'neutro'}>{abierta ? 'Sorteo abierto' : 'Sorteo finalizado'}</Etiqueta>
        <h2>{campana.nombre}</h2>
        {campana.fecha && <p><CalendarDays size={17} />{calendario(campana.fecha)}</p>}
      </div>
    </div>
    {campana.premios.length > 0 && <div className={s.premios}>
      <h3><Trophy size={18} />Premios del sorteo</h3>
      <ul>{campana.premios.map((p, i) => <li key={i}><span>{p.nombre}</span><b>× {p.cantidad}</b></li>)}</ul>
    </div>}
    {otras && <div className={s.otras}><Boton to="/mi-sorteo" variante="fantasma" icono={<ArrowLeft />}>Elegir otro sorteo</Boton></div>}
  </aside>;
}

function Comprobante({ acceso, pagoId }) {
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState('');
  const [archivo, setArchivo] = useState(null);
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!archivo) return;
    const enlace = URL.createObjectURL(archivo);
    setUrl(enlace);
    return () => URL.revokeObjectURL(enlace);
  }, [archivo]);
  async function abrir() {
    setError('');
    setCargando(true);
    try {
      const { base64, tipo } = await consultar('comprobante', { ...acceso, pagoId });
      setArchivo(new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type: tipo }));
    } catch (e) { setError(mensaje(e)); }
    finally { setCargando(false); }
  }
  return <div className={s.comprobante}>
    {archivo && url ? <>
      {archivo.type === 'application/pdf' ? <iframe src={url} title="Comprobante PDF" /> :
        <img src={url} alt="Comprobante de pago" />}
      <a href={url} download={'comprobante.' + archivo.type.split('/')[1]}><Download size={16} />Descargar</a>
      <Boton variante="fantasma" tamano="sm" icono={<X />} onClick={() => { setArchivo(null); setUrl(''); }}>Ocultar</Boton>
    </> : <Boton variante="secundario" icono={<FileText />} cargando={cargando} onClick={abrir}>Ver comprobante</Boton>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function Ficha({ datos, acceso, cerrado }) {
  const { nombre, dni, celular, ganador, pagos } = datos;
  const aprobados = pagos.filter(p => p.estado === 'aprobado');
  const tickets = aprobados.reduce((n, p) => n + p.cantidad, 0);
  const total = aprobados.reduce((n, p) => n + p.centimos, 0);
  const registro = pagos.find(p => p.estado !== 'rechazado');
  return <>
    <div className={s.titulo}><ShieldCheck size={25} />Ficha privada</div>
    <h1>{nombre}</h1>
    <small>Por privacidad, la ficha se cierra después de 5 minutos.</small>
    <dl className={s.datos}>
      <div><dt>DNI</dt><dd>{dni}</dd></div>
      <div><dt>Celular</dt><dd>{celular}</dd></div>
      {registro && <div><dt>Registro (Lima)</dt><dd>{fecha(registro.creado)}</dd></div>}
      <div><dt>Total aprobado</dt><dd>{dinero(total)}</dd></div>
    </dl>
    {ganador ? <p className={s.ganador}><Trophy size={20} />¡Ganaste! {ganador.premio} · Ticket #{numero(ganador.ticket)}</p> :
      cerrado && <p>El sorteo terminó. Ninguno de tus tickets resultó ganador.</p>}
    <section className={s.tickets}>
      <h3><Ticket size={19} />Tus tickets aprobados ({tickets})</h3>
      {tickets ? <div>{aprobados.map(p => <b key={p.id}>{rango(p)}</b>)}</div> : <p>Aún no tienes tickets aprobados.</p>}
    </section>
    <h3>Historial de pagos</h3>
    {pagos.map(p => <article className={s.pago} key={p.id}>
      <header><b>{p.metodo} · {dinero(p.centimos)}</b>
        <Etiqueta tono={{ aprobado: 'exito', pendiente: 'aviso', rechazado: 'peligro' }[p.estado]}>{p.estado}</Etiqueta>
      </header>
      <p>{fecha(p.creado)} (Lima)</p>
      {p.operacion && <p>Operación {p.operacion}</p>}
      <p>{p.desde ? 'Tickets ' + rango(p) : 'Tickets solicitados · ' + p.cantidad}</p>
      {p.comprobante && <Comprobante pagoId={p.id} acceso={acceso} />}
    </article>)}
  </>;
}

function Consulta({ campana, limpiar, sesion }) {
  const inicio = useRef(null);
  const [dni, setDni] = useState('');
  const [codigo, setCodigo] = useState('');
  const [estado, setEstado] = useState(null);
  const [datos, setDatos] = useState(null);
  const [ocupado, setOcupado] = useState(false);
  const [error, setError] = useState('');
  const acceso = { id: campana.id, dni, codigo };
  const inscrito = estado?.estado === 'inscrito';
  const ausente = estado?.estado === 'sin_registro';

  // Al cambiar de paso, el teclado y la cabecera fija pueden dejar el resultado
  // por encima del área visible. Conserva la posición si ya se ve el inicio.
  useLayoutEffect(() => {
    if (!estado && !sesion) return;
    const panel = inicio.current;
    const margen = parseFloat(getComputedStyle(panel).scrollMarginTop);
    if (panel.getBoundingClientRect().top < margen) {
      panel.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }, [estado, datos, sesion]);

  useEffect(() => {
    if (!estado) return;
    const timer = setTimeout(limpiar, 5 * 60 * 1000);
    window.addEventListener('pagehide', limpiar);
    return () => { clearTimeout(timer); window.removeEventListener('pagehide', limpiar); };
  }, [estado, datos, limpiar]);

  async function enviar(e) {
    e.preventDefault();
    if (ocupado) return;
    setOcupado(true);
    setError('');
    try {
      if (estado) setDatos(await consultar('ficha', acceso));
      else setEstado(await consultar('estado', { id: campana.id, dni }));
    } catch (err) { setError(mensaje(err)); }
    finally { setOcupado(false); }
  }
  return <section ref={inicio} className={s.consulta} aria-label="Consulta de inscripción">
    {datos ? <Ficha datos={datos} acceso={acceso} cerrado={campana.estado === 'cerrado'} /> : <>
      {!estado ? <>
        <h1>Consulta tu <span className={s.subrayado}>inscripción<Trazo className={s.trazo} /></span></h1>
        <p>Ingresa el DNI con el que te registraste para verificar si participas en este sorteo.</p>
      </> : <div role="status">
        <Sello tamano={48} className={s.icono}>{inscrito ? <CheckCircle2 /> : ausente ? <Search /> : <Clock3 />}</Sello>
        <h1>{inscrito ? '¡Inscripción confirmada!' : ausente ? 'Sin inscripción activa' : 'Pago en revisión'}</h1>
        <p>DNI ••••{dni.slice(-4)}</p>
        {inscrito ? <p className={s.resumen}><Ticket size={20} />{estado.tickets} {estado.tickets === 1 ? 'ticket aprobado' : 'tickets aprobados'}</p> :
          <p>{ausente ? 'Verifica el DNI y el sorteo. Si ya enviaste tu pago, consulta con el organizador.' :
            'Recibimos tu registro. Tus tickets se asignarán al aprobar el pago.'}</p>}
      </div>}
      {!ausente && <form onSubmit={enviar} autoComplete="off">
        {estado ? <>
          <h3><LockKeyhole size={17} />Ver mi ficha completa</h3>
          <p>Usa el código privado del organizador para consultar tus datos, números de ticket y comprobantes.</p>
          <Campo etiqueta="Código privado" icono={<LockKeyhole />} type="password" required autoComplete="one-time-code" maxLength={24} disabled={ocupado}
            placeholder="XXXX-XXXX-XXXX-XXXX" value={codigo} onChange={e => setCodigo(e.target.value)} />
        </> : <Campo etiqueta="Número de DNI" icono={<IdCard />} required inputMode="numeric" pattern="[0-9]{8}" maxLength={8} disabled={ocupado}
          placeholder="8 dígitos" value={dni} onChange={e => setDni(e.target.value.replace(/\D/g, ''))} />}
        {error && <p role="alert">{error}</p>}
        <Boton type="submit" bloque tamano="lg" cargando={ocupado} icono={estado ? <LockKeyhole /> : <Search />}>
          {estado ? 'Ver mi ficha' : 'Buscar por DNI'}
        </Boton>
      </form>}
      {!estado && <p className={s.nota}><ShieldCheck size={19} />Tus datos y comprobantes están protegidos con un código privado.</p>}
    </>}
    {estado && <Boton variante="fantasma" bloque className={s.volver} icono={<ArrowLeft />} onClick={limpiar}>
      {datos ? 'Cerrar ficha y consultar otro DNI' : 'Consultar otro DNI'}
    </Boton>}
  </section>;
}

function Portal({ id }) {
  const [sorteos, setSorteos] = useState(null);
  const [error, setError] = useState('');
  const [intento, setIntento] = useState(0);
  const [sesion, setSesion] = useState(0);
  const limpiar = React.useCallback(() => setSesion(n => n + 1), []);
  useEffect(() => {
    let vigente = true;
    consultar('sorteos').then(lista => { if (vigente) setSorteos(lista); })
      .catch(e => { if (vigente) setError(mensaje(e)); });
    return () => { vigente = false; };
  }, [intento]);
  const campana = id ? sorteos?.find(sorteo => sorteo.id === id) : sorteos?.length === 1 && sorteos[0];
  if (campana) return <div className={s.panel}>
    <Campana campana={campana} otras={sorteos.length > 1} />
    <Consulta campana={campana} key={sesion} sesion={sesion} limpiar={limpiar} />
  </div>;
  if (error) return <section className={s.lista} role="alert">
    <EstadoVacio titulo="No se pudo cargar el portal" texto={error}>
      <Boton onClick={() => { setError(''); setIntento(n => n + 1); }}>Reintentar</Boton>
    </EstadoVacio>
  </section>;
  if (!sorteos) return <p role="status">Cargando sorteos…</p>;
  if (id || !sorteos.length) return <section className={s.lista}>
    <EstadoVacio titulo={id ? 'Sorteo no disponible' : 'No hay sorteos para consultar'}
      texto={id ? 'Revisa el enlace con el organizador del sorteo.' : 'Cuando se habilite la consulta, podrás verificar tu inscripción con tu DNI.'}>
      {sorteos.length ? <Boton to="/mi-sorteo">Ver sorteos disponibles</Boton> :
        <Boton to="/tienda" variante="secundario">Ver la tienda</Boton>}
    </EstadoVacio>
  </section>;
  return <section className={s.lista}>
    <h1>Elige tu sorteo</h1>
    <p>Consulta tu inscripción con tu DNI. No necesitas una cuenta.</p>
    {sorteos.map(c => <Link className={s.opcion} key={c.id} to={'/mi-sorteo/' + c.id}>
      <Ticket /><span>{c.nombre}<small>{c.estado === 'abierto' ? 'Abierto' : 'Finalizado'}{c.fecha && ' · ' + calendario(c.fecha)}</small></span><ArrowRight />
    </Link>)}
  </section>;
}

export default function MiSorteo() {
  const { id } = useParams();
  return <div className={s.pagina + ' ph-no-capture'} data-clarity-mask="true" translate="no">
    <Portal key={id || ''} id={id} />
  </div>;
}
