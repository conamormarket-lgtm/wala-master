import React, { useState } from 'react';
import { Copy, ExternalLink, KeyRound } from 'lucide-react';
import { llamar } from './api';
import { fecha } from './modelo.mjs';
import s from './Sorteos.module.css';

const urlPortal = id => window.location.origin + '/mi-sorteo/' + id;

function Copiar({ texto, children }) {
  const [estado, setEstado] = useState('');
  async function copiar() {
    try {
      await navigator.clipboard.writeText(texto);
      setEstado('Copiado');
    } catch {
      setEstado('Selecciona y copia el texto manualmente.');
    }
  }
  return <>
    <button type="button" onClick={copiar}><Copy size={16} />{children}</button>
    {estado && <small role="status">{estado}</small>}
  </>;
}

export function Portal({ campana, guardar }) {
  const { id, revision, portalActivo: activo } = campana;
  const url = urlPortal(id);
  return <div className={s.ficha}>
    <h3>{campana.nombre}</h3>
    <p>Al activar la consulta, el sorteo y sus premios aparecerán en el portal de Walá.
      Se podrá consultar la inscripción y la cantidad de tickets aprobados por DNI, nombre completo, celular o número de operación.</p>
    {activo && <>
      <label>Enlace público<input value={url} readOnly onFocus={e => e.target.select()} /></label>
      <div className={s.acciones}>
        <Copiar texto={url}>Copiar enlace</Copiar>
        <a href={url} target="_blank" rel="noopener noreferrer">Ver portal <ExternalLink size={14} /></a>
      </div>
    </>}
    <p>Para compartir la ficha y los comprobantes, abre <b>Participantes → Ver pagos → Código de consulta</b>.</p>
    {activo && <p className={s.aviso}>Desactivar el portal también invalidará todos los códigos emitidos.</p>}
    <button className={activo ? '' : s.principal} onClick={() => guardar('portal', { id, revision, activo: !activo })}>
      {activo ? 'Desactivar consulta pública' : 'Activar consulta pública'}
    </button>
  </div>;
}

export function CodigoConsulta({ campana, persona, ejecutar }) {
  const [acceso, setAcceso] = useState(null);
  const generar = () => ejecutar(async () => {
    const datos = await llamar('codigo', { id: campana.id, dni: persona.dni, celular: persona.celular });
    setAcceso(datos);
  });
  return <div className={s.ficha}>
    <h3>{persona.nombre}</h3>
    <p>DNI {persona.dni} · Cel. {persona.celular}</p>
    <p>Confirma la identidad antes de entregar el código. Permite ver la ficha, los pagos y los comprobantes de esta persona durante 24 horas.</p>
    {acceso ? <div className={s.ficha} key={acceso.codigo}>
      <label>Código privado<input className="ph-no-capture" data-clarity-mask="true" readOnly value={acceso.codigo}
        onFocus={e => e.target.select()} /></label>
      <p>Vence el {fecha(acceso.vence)} (Lima). Solo se muestra aquí una vez.</p>
      <Copiar texto={'Consulta tu inscripción en ' + urlPortal(campana.id) + '\nTu código privado es ' + acceso.codigo + '. No lo compartas.'}>
        Copiar enlace y código
      </Copiar>
    </div> : <>
      <p className={s.aviso}>Generar un código reemplaza el anterior. No se envía automáticamente.</p>
      <button type="button" className={s.principal} onClick={generar}><KeyRound size={16} />Generar código privado</button>
    </>}
  </div>;
}
