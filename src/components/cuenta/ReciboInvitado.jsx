import React, { useState } from 'react';
import { Copy, Download, Package } from 'lucide-react';
import Boton from '../../componentes/kit/Boton';
import { agruparClave, recordarSeguimiento } from '../../services/seguimientoInvitado.mjs';
import s from './SeguimientoInvitado.module.css';

export default function ReciboInvitado({ numero, clave }) {
  const [aviso, setAviso] = useState('');
  const datos = () => ['Walá · Pedido ' + numero, 'Clave ' + agruparClave(clave),
    window.location.origin + '/seguimiento'].join('\n');
  const descargar = () => {
    const enlace = document.createElement('a');
    const url = URL.createObjectURL(new Blob([datos()], { type: 'text/plain;charset=utf-8' }));
    enlace.href = url;
    enlace.download = 'Wala-' + numero + '.txt';
    enlace.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const copiar = async () => {
    try {
      await navigator.clipboard.writeText(datos());
      setAviso('Número, clave y enlace copiados.');
    } catch {
      setAviso('Selecciona y guarda la clave junto con tu número de pedido.');
    }
  };
  return (
    <section className={s.recibo} aria-label="Seguimiento sin cuenta">
      <strong>Tu clave privada de seguimiento</strong>
      <code translate="no" className="ph-no-capture" data-clarity-mask="true">{agruparClave(clave)}</code>
      <p>Guárdala junto al número de pedido. Con ambos podrás consultar el estado desde cualquier dispositivo.</p>
      <div className={s.acciones}>
        <Boton variante="contorno" icono={<Copy />} onClick={copiar}>Copiar datos</Boton>
        <Boton variante="contorno" icono={<Download />} onClick={descargar}>Descargar</Boton>
        <Boton to="/seguimiento" icono={<Package />} onClick={() => recordarSeguimiento(numero, clave)}>Seguir mi pedido</Boton>
      </div>
      {aviso && <p role="status">{aviso}</p>}
      <p>Si creas una cuenta y verificas el mismo correo de compra, tus pedidos aparecerán en «Mis pedidos».</p>
      <Boton variante="fantasma" to="/registro?redirect=%2Fcuenta%2Fpedidos">Crear cuenta</Boton>
    </section>
  );
}
