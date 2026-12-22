import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import styles from './PoliticasPrivacidad.module.css';
import { T } from '../i18n/useTranslatedText';

import { PRIVACIDAD } from '../config/legales/privacidad';

// El interruptor de diseño conserva el documento y la fecha de la página principal.
const PoliticasPrivacidadViejo = () => {
  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <p className={styles.eyebrow}><T>Legal</T></p>
        <h1 className={styles.title}><T>{PRIVACIDAD.titulo}</T></h1>
        <p className={styles.lastUpdated}><T>Última actualización</T>: {PRIVACIDAD.actualizado}</p>
      </header>

      <main className={styles.content}>
        {PRIVACIDAD.secciones.map(({ id, titulo, parrafos, lista, destacado, contacto }, index) => (
          <section key={id} id={id} className={styles.section}>
            <h2 className={styles.sectionTitle}><T>{`${index + 1}. ${titulo}`}</T></h2>
            {parrafos?.map(texto => (
              <p className={styles.paragraph} key={texto}><T>{texto}</T></p>
            ))}
            {lista && (
              <ul className={styles.list}>
                {lista.map(({ etiqueta, texto }) => (
                  <li className={styles.listItem} key={texto}>
                    {etiqueta && <strong><T>{etiqueta}</T>: </strong>}
                    <T>{texto}</T>
                  </li>
                ))}
              </ul>
            )}
            {destacado && <p className={styles.contactBox}><T>{destacado}</T></p>}
            {contacto && (
              <div className={styles.contactBox}>
                <p><strong><T>{contacto.equipo}</T></strong></p>
                {contacto.lineas.map(linea => <p key={linea}><T>{linea}</T></p>)}
              </div>
            )}
          </section>
        ))}
      </main>

      <nav className={styles.pie}>
        <span><T>¿Buscabas las condiciones del servicio?</T></span>
        <Link to="/terminos-y-condiciones" className={styles.pieEnlace}>
          <T>Términos y Condiciones</T>
          <ArrowRight size={16} aria-hidden="true" />
        </Link>
      </nav>
    </div>
  );
};

export default PoliticasPrivacidadViejo;
