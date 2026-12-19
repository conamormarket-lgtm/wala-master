import React, { lazy, Suspense } from 'react';
import { useLocation, Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { tieneCuenta } from '../utils/rutaPrivada';
import useLoViejo from '../hooks/useLoViejo';
import MarcoDeCuenta from '../components/cuenta/MarcoDeCuenta';

// La página de antes solo baja con el interruptor cuentaVieja.
const CuentaLayoutViejo = lazy(() => import('./CuentaLayoutViejo'));

// El marco de /cuenta (MarcoCuenta), paso 6 de la migración: el kit. cuentaVieja (useLoViejo('cuenta'):
// en Firestore el campo es cuentaViejo) vuelve a la de antes (CuentaLayoutViejo.jsx).
const CuentaLayout = () => {
  const cuentaVieja = useLoViejo('cuenta');
  const { user, loading } = useAuth();
  const { pathname } = useLocation();
  const pedidos = /^\/cuenta\/(pedidos|rastreo)\/?$/.test(pathname);
  if (pedidos && !loading && !tieneCuenta(user)) return <Navigate to="/seguimiento" replace />;
  if (!cuentaVieja || pedidos || pathname.startsWith('/cuenta/pedidos/') || !tieneCuenta(user)) return <MarcoDeCuenta />;
  return (
    <Suspense fallback={null}>
      <CuentaLayoutViejo />
    </Suspense>
  );
};

export default CuentaLayout;
