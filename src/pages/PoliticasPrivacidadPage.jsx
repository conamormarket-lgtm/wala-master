import React, { lazy, Suspense, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import useLoViejo from '../hooks/useLoViejo';
import LegalDeTienda from '../components/legales/LegalDeTienda';
import { PRIVACIDAD } from '../config/legales/privacidad';

// La página de antes solo baja si el interruptor legalesViejo está puesto.
const PoliticasPrivacidadViejo = lazy(() => import('./PoliticasPrivacidadViejo'));

// La ruta se carga de forma diferida. Esperar al documento y al reinicio de ScrollToTop.
function EnlaceDePrivacidad() {
  const { hash } = useLocation();
  useEffect(() => {
    const id = hash.slice(1);
    if (!id || !PRIVACIDAD.secciones.some((seccion) => seccion.id === id)) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(id)?.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, [hash]);
  return null;
}

/*
 * Paso 6 de la migración (LEGALES.md): la política de privacidad (/politicas-privacidad) con el kit
 * (PaginaLegal). legalesViejo (useLoViejo('legales'): en Firestore
 * `legalesViejo: true`; en localStorage, "legales") vuelve a la de antes.
 */
const PoliticasPrivacidadPage = () => {
  const legalesViejo = useLoViejo('legales');
  return (
    <Suspense fallback={null}>
      {legalesViejo ? <PoliticasPrivacidadViejo /> : <LegalDeTienda tipo="privacidad" documento={PRIVACIDAD} />}
      <EnlaceDePrivacidad key={String(legalesViejo)} />
    </Suspense>
  );
};

export default PoliticasPrivacidadPage;
