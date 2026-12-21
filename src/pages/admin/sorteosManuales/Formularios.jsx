import React, { useEffect, useRef, useState } from 'react';
import { Download, FileSpreadsheet, FileText, Printer, X } from 'lucide-react';
import { cargarComprobante, llamar } from './api';
import { dinero, fecha, formatos, metodos, rango, resumen } from './modelo.mjs';
import s from './Sorteos.module.css';

export function Dialogo({ titulo, cerrar, ocupado, error, children }) {
  const ref = useRef();
  useEffect(() => {
    const dialogo = ref.current;
    dialogo.showModal();
    return () => dialogo.close();
  }, []);
  return (
    <dialog ref={ref} className={s.dialogo} aria-labelledby="titulo-dialogo"
      onCancel={e => { e.preventDefault(); if (!ocupado) cerrar(); }}>
      <header><h2 id="titulo-dialogo">{titulo}</h2>
        <button type="button" disabled={ocupado} onClick={cerrar} aria-label="Cerrar"><X size={18} /></button>
      </header>
      <fieldset disabled={ocupado}>{children}</fieldset>
      {(error || ocupado) && <p className={error ? s.error : s.aviso} role="alert">{error || 'Procesando…'}</p>}
    </dialog>
  );
}

export function Campana({ actual, guardar }) {
  const [id] = useState(() => actual?.id || crypto.randomUUID());
  return (
    <form onSubmit={e => {
      e.preventDefault();
      guardar(actual ? 'editar' : 'crear', { id, revision: actual?.revision, ...Object.fromEntries(new FormData(e.currentTarget)) });
    }}>
      <label>Nombre del sorteo<input name="nombre" required minLength={3} maxLength={90}
        placeholder="Ej. Sorteo de verano" defaultValue={actual?.nombre} /></label>
      <label>Premio<input name="premio" maxLength={160} defaultValue={actual?.premio} /></label>
      <label>Fecha prevista<input name="fecha" type="date" defaultValue={actual?.fecha} /></label>
      <p>La fecha es informativa. El registro se cierra al confirmar el resultado.</p>
      <button className={s.principal}>{actual ? 'Guardar cambios' : 'Crear sorteo'}</button>
    </form>
  );
}

function Visor({ archivo }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!archivo) return;
    const enlace = URL.createObjectURL(archivo);
    setUrl(enlace);
    return () => URL.revokeObjectURL(enlace);
  }, [archivo]);
  if (!archivo || !url) return null;
  return <div className={s.visor}>
    {archivo.type === 'application/pdf'
      ? <iframe title="Comprobante PDF" src={url} />
      : <img src={url} alt="Comprobante de pago" />}
    <a href={url} download={'comprobante.' + archivo.type.split('/')[1]}><Download size={15} /> Descargar comprobante</a>
  </div>;
}

export function Registro({ campana, personas, guardar, inicial }) {
  const [pagoId] = useState(() => crypto.randomUUID());
  const [dni, setDni] = useState(inicial?.dni || '');
  const [metodo, setMetodo] = useState('Yape');
  const [archivo, setArchivo] = useState(null);
  const existente = personas.find(p => p.dni === dni);
  const efectivo = metodo === 'Efectivo';
  function enviar(e) {
    e.preventDefault();
    const { monto, cantidad, aprobado, ...resto } = Object.fromEntries(new FormData(e.currentTarget));
    guardar('registrar', { ...resto, id: campana.id, pagoId, metodo, dni,
      centimos: Math.round(Number(monto) * 100), cantidad: Number(cantidad), aprobado: !!aprobado }, archivo);
  }
  return <form onSubmit={enviar}>
    <div className={s.campos}>
      <label>DNI<input inputMode="numeric" pattern="[0-9]{8}" maxLength={8} required value={dni}
        onChange={e => setDni(e.target.value.replace(/\D/g, ''))} placeholder="8 dígitos" /></label>
      <label>Celular<input key={existente?.dni || 'nuevo'} name="celular" type="tel" required
        defaultValue={existente?.celular} readOnly={!!existente} placeholder="9 dígitos" /></label>
    </div>
    <label>Nombres y apellidos<input key={existente?.dni || 'nuevo'} name="nombre" required minLength={3} maxLength={100}
      defaultValue={existente?.nombre} readOnly={!!existente} /></label>
    {existente && <p>Se añadirá otro pago a la misma persona.</p>}
    <div className={s.campos}>
      <label>Monto pagado (S/)<input name="monto" type="number" step="0.01" min="0.01" max="999999.99" required placeholder="0.00" /></label>
      <label>Cantidad de tickets<input name="cantidad" type="number" defaultValue="1" min="1" max="10000" required /></label>
      <label>Método de pago<select value={metodo} onChange={e => setMetodo(e.target.value)}>
        {metodos.map(m => <option key={m}>{m}</option>)}</select></label>
      <label>N.º de operación{efectivo && ' (opcional)'}<input name="operacion" required={!efectivo} maxLength={50} /></label>
    </div>
    <label>Comprobante{efectivo && ' (opcional)'}
      <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" required={!efectivo}
        onChange={e => setArchivo(e.target.files[0] || null)} />
      <small>JPG, PNG, WebP o PDF de hasta 4 MB</small>
    </label>
    {archivo?.size > 4194304 ? <p className={s.error}>El archivo supera los 4 MB.</p> :
      <Visor archivo={archivo} />}
    <label className={s.check}><input type="checkbox" name="aprobado" /> Ya verifiqué el pago y quiero aprobarlo ahora</label>
    <p>Si queda pendiente, se le asignarán tickets cuando se apruebe el pago.</p>
    <button className={s.principal} disabled={archivo?.size > 4194304}>Registrar pago</button>
  </form>;
}

function Recibo({ id, pago }) {
  const [archivo, setArchivo] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let vigente = true;
    cargarComprobante(id, pago.id).then(file => { if (vigente) setArchivo(file); })
      .catch(() => { if (vigente) setError('No se pudo recuperar el comprobante. Vuelve a abrir el pago.'); });
    return () => { vigente = false; };
  }, [id, pago.id]);
  if (error) return <p className={s.error}>{error}</p>;
  return archivo ? <Visor archivo={archivo} /> : <p>Cargando comprobante…</p>;
}

export function DetallePago({ campana, pago, guardar }) {
  const [decision, setDecision] = useState('');
  return <div className={s.ficha}>
    <h3>{pago.nombre}</h3>
    <p>DNI {pago.dni} · Cel. {pago.celular}</p>
    <strong>{dinero(pago.centimos)} · {pago.metodo} {pago.operacion && '· Op. ' + pago.operacion}</strong>
    <p>{pago.cantidad} ticket(s) · {pago.estado} {pago.desde && '· N.º ' + rango(pago)}</p>
    <p>Registro de {pago.registradoPor.correo} · {fecha(pago.creado)}</p>
    {pago.revisado && <p>Revisión de {pago.revisadoPor.correo} · {fecha(pago.revisado)}</p>}
    {pago.motivo && <p>Motivo del rechazo · {pago.motivo}</p>}
    {pago.tipo ? <Recibo id={campana.id} pago={pago} /> : <p>Pago en efectivo sin archivo adjunto.</p>}
    {pago.estado === 'pendiente' && !decision && <div className={s.acciones}>
      <button onClick={() => setDecision('rechazado')}>Rechazar</button>
      <button className={s.principal} onClick={() => setDecision('aprobado')}>Aprobar pago</button>
    </div>}
    {decision && <form onSubmit={e => {
      e.preventDefault();
      guardar('revisar', { id: campana.id, pagoId: pago.id, estado: decision, motivo: new FormData(e.currentTarget).get('motivo') });
    }}>
      {decision === 'rechazado'
        ? <label>Motivo del rechazo<input name="motivo" minLength={3} maxLength={160} required /></label>
        : <p>Confirma que recibiste {dinero(pago.centimos)}. Se emitirán {pago.cantidad} ticket(s).</p>}
      <div className={s.acciones}>
        <button type="button" onClick={() => setDecision('')}>Volver</button>
        <button className={s.principal}>{decision === 'aprobado' ? 'Confirmar aprobación' : 'Confirmar rechazo'}</button>
      </div>
    </form>}
  </div>;
}

export function Finalizar({ campana, totales, guardar }) {
  const [modo, setModo] = useState('digital');
  const fisico = modo === 'fisico';
  return <form onSubmit={e => {
    e.preventDefault();
    const campos = new FormData(e.currentTarget);
    const numeros = fisico ? String(campos.get('numeros')).trim().split(/[,\s]+/).map(Number) : [];
    guardar('cerrar', { id: campana.id, revision: campana.revision, modalidad: modo, numeros,
      ganadores: fisico ? numeros.length : Number(campos.get('cantidad')) });
  }}>
    <p>Personas habilitadas en todo el sorteo · {totales.elegibles}. Tickets aprobados · {campana.tickets}.
      Cada ticket vale una oportunidad y cada persona puede ganar una sola vez.</p>
    <label>Modalidad<select value={modo} onChange={e => setModo(e.target.value)}>
      <option value="digital">Elegir al azar</option><option value="fisico">Registrar ganadores del ánfora</option>
    </select></label>
    {/* La cantidad digital nunca debe convertirse en un número ganador del ánfora. */}
    {fisico ? <label key="fisico">Tickets ganadores separados por comas
      <input required autoComplete="off" name="numeros" placeholder="0001, 0012"
        pattern="[0-9]+( *, *[0-9]+)*" title="Ingresa los números de los tickets separados por comas." />
    </label> : <label key="digital">Número de ganadores
      <input name="cantidad" type="number" defaultValue={1} min={1} max={Math.min(50, totales.elegibles)} required />
    </label>}
    <label className={s.check}><input type="checkbox" required key={modo} /> Entiendo que el cierre es definitivo y no se podrá repetir el sorteo.</label>
    <button className={s.principal}>{fisico ? 'Guardar resultado y cerrar' : 'Sortear y cerrar'}</button>
  </form>;
}

export function Salida({ campana, pagos, visibles, hayFiltros, ejecutar }) {
  const [formato, setFormato] = useState('participantes');
  const [filtrado, setFiltrado] = useState(false);
  const lista = filtrado ? visibles : pagos;
  const totales = resumen(lista);
  const tickets = ['recortables', 'tickets'].includes(formato);
  const cantidad = tickets ? totales.tickets : formato === 'participantes' ? totales.personas.length : lista.length;
  const generar = accion => ejecutar(async () => {
    const [{ exportar }] = await Promise.all([
      import('./exportar.mjs'), llamar('verificar', { id: campana.id, revision: campana.revision }),
    ]);
    await exportar(accion, formato, campana, lista, filtrado);
  });
  return <div className={s.ficha}>
    <label>Documento<select value={formato} onChange={e => setFormato(e.target.value)}>
      {Object.entries(formatos).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
    </select></label>
    {hayFiltros && <label>Alcance<select value={filtrado ? 'filtro' : 'todo'} onChange={e => setFiltrado(e.target.value === 'filtro')}>
      <option value="todo">Todo el sorteo</option><option value="filtro">Solo los resultados filtrados</option>
    </select></label>}
    <p>Participantes · {totales.personas.length} · Tickets aprobados · {totales.tickets} · {dinero(totales.centimos)}</p>
    {formato === 'participantes' && <p>Una fila por DNI. Incluye pagos pendientes en una columna aparte y excluye los rechazados.</p>}
    {tickets && <p>Una oportunidad por ticket aprobado. {formato === 'recortables' && 'Se imprimen 12 por hoja A4.'}</p>}
    {totales.pendientes > 0 && tickets && <p className={s.aviso}>Aún hay {totales.pendientes} pagos sin revisar.</p>}
    <div className={s.acciones}>
      <button disabled={!cantidad} onClick={() => generar('imprimir')} className={s.principal}><Printer size={17} /> Imprimir</button>
      <button disabled={!cantidad} onClick={() => generar('pdf')}><FileText size={17} /> PDF</button>
      {formato !== 'recortables' && <button disabled={!cantidad} onClick={() => generar('excel')}><FileSpreadsheet size={17} /> Excel</button>}
    </div>
  </div>;
}
