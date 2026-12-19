import React, { useEffect, useRef, useState } from 'react';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { PackageCheck, RefreshCw } from 'lucide-react';
import Boton from '../componentes/kit/Boton';
import { useAuth } from '../contexts/AuthContext';
import { tieneCuenta } from '../utils/rutaPrivada';
import { olvidarSeguimiento, ultimoSeguimiento } from '../services/seguimientoInvitado.mjs';
import s from '../components/cuenta/SeguimientoInvitado.module.css';

const estados = {
  recibido: ['Pedido recibido', 'Aún falta la confirmación del pago. Si ya enviaste el comprobante, espera la validación de la tienda.'],
  adelanto: ['Adelanto recibido', 'La tienda recibió tu adelanto.'],
  pagado: ['Pago confirmado', 'La tienda recibió tu pago.'],
  produccion: ['En preparación', 'Estamos preparando tu pedido.'],
  enviado: ['En camino', 'Tu pedido salió para entrega.'],
  entregado: ['Entregado', 'Tu pedido figura como entregado.'],
  pausa: ['En pausa', 'Comunícate con la tienda para revisar la entrega.'],
  anulado: ['Pedido anulado', 'Si necesitas ayuda, comunícate con la tienda.'],
};

export default function SeguimientoInvitado() {
  const { user } = useAuth();
  const [ultimo] = useState(ultimoSeguimiento);
  const [numero, setNumero] = useState(ultimo?.numero || '');
  const [clave, setClave] = useState(ultimo?.clave || '');
  const [email, setEmail] = useState('');
  const [recuperar, setRecuperar] = useState(false);
  const [resultado, setResultado] = useState(null);
  const [aviso, setAviso] = useState('');
  const [error, setError] = useState('');
  const [ocupado, setOcupado] = useState(false);
  const iniciado = useRef(false);

  const consultar = async (evento) => {
    evento?.preventDefault();
    setError(''); setAviso(''); setOcupado(true);
    try {
      if (recuperar) {
        await httpsCallable(getFunctions(), 'solicitarCodigoPedido')({ numero, email: email.trim() });
        setRecuperar(false);
        setClave('');
        setAviso('Si los datos coinciden, recibirás un código para una consulta. Vence en 10 minutos.');
      } else {
        const { data } = await httpsCallable(getFunctions(), 'consultarPedidoInvitado')({ numero, clave });
        setResultado(data);
        if (clave.trim().length === 8) setClave('');
      }
    } catch (err) {
      setResultado(null);
      setError(['functions/permission-denied', 'functions/resource-exhausted', 'functions/failed-precondition'].includes(err.code)
        ? err.message : 'No pudimos consultar el pedido. Inténtalo nuevamente en unos minutos.');
    } finally { setOcupado(false); }
  };
  useEffect(() => {
    if (!ultimo || iniciado.current) return;
    iniciado.current = true;
    consultar();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const limpiar = () => {
    olvidarSeguimiento();
    setResultado(null); setNumero(''); setClave(''); setEmail(''); setError(''); setAviso('');
  };
  const estado = estados[resultado?.estado];
  return (
    <section className={s.panel} aria-label="Seguimiento de compras">
      <h1>Seguir mi pedido</h1>
      {estado ? (
        <div className={s.resultado} role="status">
          <PackageCheck aria-hidden="true" />
          <strong>Pedido {resultado.numero}</strong>
          <h2>{estado[0]}</h2>
          <p>{estado[1]}</p>
          {clave && <Boton icono={<RefreshCw />} variante="contorno" cargando={ocupado} onClick={consultar}>Actualizar estado</Boton>}
          <Boton variante="fantasma" disabled={ocupado} onClick={limpiar}>Cerrar y consultar otro pedido</Boton>
        </div>
      ) : (
        <form onSubmit={consultar}>
          <p>{recuperar ? 'Escribe el correo que usaste al comprar para recibir un código temporal.'
            : 'Usa el número y la clave privada que recibiste al terminar tu compra. Puedes hacerlo sin cuenta.'}</p>
          <label>Número de pedido
            <input required maxLength={67} placeholder="PD-…" value={numero} onChange={(e) => setNumero(e.target.value)} autoComplete="off" />
          </label>
          {recuperar ? (
            <label>Correo de compra
              <input type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
            </label>
          ) : (
            <label>Clave de seguimiento
              <input type="password" className="ph-no-capture" data-clarity-mask="true" required maxLength={40} value={clave} onChange={(e) => setClave(e.target.value)} autoComplete="one-time-code" />
            </label>
          )}
          {aviso && <p role="status">{aviso}</p>}
          {error && <p role="alert">{error}</p>}
          <Boton type="submit" cargando={ocupado}>{recuperar ? 'Enviar código' : 'Consultar pedido'}</Boton>
          {import.meta.env.VITE_GUEST_MAIL_ENABLED === 'true' && (
            <Boton variante="fantasma" disabled={ocupado} onClick={() => { setRecuperar(!recuperar); setError(''); setAviso(''); }}>
              {recuperar ? 'Ya tengo mi clave' : 'Perdí mi clave'}
            </Boton>
          )}
        </form>
      )}
      <footer>
        <p>{estado ? 'Para ver todas tus compras, verifica en tu cuenta el correo que usaste al comprar.'
          : '¿Perdiste tu clave? También puedes recuperar tus pedidos al verificar el correo de compra en tu cuenta.'}</p>
        <div className={s.acciones}>
          {tieneCuenta(user) ? <Boton to="/cuenta/pedidos">Mis pedidos</Boton> : (
            <>
              <Boton variante="contorno" to="/login?redirect=%2Fcuenta%2Fpedidos">Iniciar sesión</Boton>
              <Boton variante="fantasma" to="/registro?redirect=%2Fcuenta%2Fpedidos">Crear cuenta</Boton>
            </>
          )}
        </div>
      </footer>
    </section>
  );
}
