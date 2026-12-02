# TradrBot en Solana — resumen

Todo vive en `~/dev/tradrbot-solana` → GitHub `TradrBot/tradrbot-sol` (privado). Nada desplegado.

## Qué hay

| Parte | Qué hace | Tests |
|---|---|---|
| **Programa** (`programs/`, Rust/Anchor, ~2.000 líneas) | El exchange completo: depósitos (con el $1 de activación), long/short contra la casa hasta 1000x, misma matemática de PnL que Robinhood, liquidaciones, cola de pagos, comisiones (normales, agentes de IA, por días), pausa, retiro de mercados, salida de emergencia, sesiones de un clic, rondas semanales de recompensas por puntos | 20 de punta a punta + 4 de matemática |
| **Cliente TS** (`clients/js`) | Generado del programa: backend y front arman las transacciones con la misma interfaz. Incluye el script de puesta en marcha (BTC, ETH y **SOL**, con los parámetros de Robinhood), probado en un validador local | — |
| **Backend** (`backend/`, TypeScript, ~7.000 líneas) | Relayer (paga el gas: el usuario nunca necesita SOL), precios de Pyth, keepers (liquidador, cola de pagos, tamaños de mercado, recompensas, NFT, sesiones vencidas), indexador con la misma API que Robinhood, perfiles, tablas, agentes de IA con su runner | 68 |
| **Front** (`frontend/`) | La misma app de tradrbot.com con Phantom / Solflare / Backpack, sesión de un clic, aviso claro del $1 de activación, aviso de liquidación, pool de puntos por liquidación | 28 |

## Decisiones que tomé

- **USDG real de Solana** (Token-2022). Tiene una comisión de transferencia (0% hoy) que Paxos puede prender: el programa acredita solo lo que llega al vault.
- **NFT con Metaplex Core** (el estándar), bloqueado para transferir hasta que lo habiliten. No hay contrato propio que auditar.
- **Sin token ni tokenomics** (es TGE).
- **Precios solo hacia adelante:** cada mercado no acepta un precio más viejo que el último que usó.
- **Pool de puntos por liquidación:** 500 / 250 / 100 puntos por dólar de margen liquidado hasta $1M, sin topes.
- **Reparto semanal de USDG:** cuenta **puntos por volumen + puntos por liquidación** (los dos cuestan plata real). Quedan afuera onboarding, agentes y referidos, para que nadie farmee el reparto con wallets nuevas.
- **Sin "quizás migramos a Solana" en público.**

## Seguridad: 2 auditorías independientes + mi revisión

**Programa.** Nada crítico. Arreglado, con un test cada uno:
- Elegir a dedo un precio favorable de los últimos segundos. Demostrado con +42% sin que el precio se moviera.
- Liquidar con un precio de antes de abrir la posición.
- Trabar la cola de pagos mandando centavos a una dirección.
- Robar el rent de las sesiones, o borrar la marca de agente para pagar menos comisión.
- Que cualquiera inicialice el programa antes que nosotros.
- Eventos que se podían ocultar al indexador. Ahora van como instrucciones internas.
- Choques entre trades simultáneos de distintas personas.

**Backend.** Arreglado:
- Bloquear a otra wallet gastándole los límites.
- Hacer que el relayer pague comisiones máximas: unos 50 SOL/día por IP.
- Rent de sesiones que nunca volvía al relayer.
- Que el relayer publique precios de Pyth gratis para trades que igual fallan.
- Filtrar la URL privada del RPC.
- Farmear el reparto de USDG con wallets nuevas.

El relayer tiene una lista cerrada de lo que acepta firmar, topes de gasto por wallet y globales, y simula todo antes de firmar.

**Riesgos que no dependen de nosotros**, documentados en `ARCHITECTURE.md`:
- Paxos puede mover fondos de cualquier cuenta de USDG, incluido el vault.
- Si Paxos activa ciertas extensiones del token, los depósitos se frenan hasta adaptar la app.

## Lo que NO está probado (necesita devnet)

En un validador local sí funcionan de punta a punta el depósito, el retiro, las sesiones, el registro de agentes y los perfiles. No pudieron correr en local, porque Pyth y Metaplex no existen ahí:
- abrir y cerrar posiciones con precio real;
- liquidaciones;
- la publicación de precios de Pyth;
- el minteo del NFT.

Tampoco se probó con una wallet real.

## Para mañana (devnet)

1. ~~Backup del keypair del programa~~: copia en `~/.tradrbot/solana/` (falta una segunda copia fuera de la Mac).
2. Crear las wallets: admin/deployer, relayer, keeper, tesorería y el firmante del oráculo (solo firma, no necesita SOL). Cargarles SOL de devnet; el deploy pide unos 5 SOL.
3. Deploy del programa, después `clients/js/scripts/setup.ts` con un USDG de prueba (el faucet del relayer lo reparte) y `ORACLE_SIGNER=<dirección del firmante>`.
4. Levantar el backend (Postgres + `fair-oracle` + los servicios, con `ORACLE=fair` y `HERMES_URL` apuntando al fair-oracle) y el front apuntando a devnet.
5. Probar con Phantom: depósito, sesión, abrir/cerrar, una liquidación, la cola y el NFT.

## Pendiente / preguntas

- **Costo de Pyth:** casi cada trade paga una publicación de precio. Hay que medirlo en devnet.
- **Mercado SOL en la app:** está en el programa pero no en la app (solo BTC y ETH).
- **No portado:** tweets, `/api/token`, `/api/rate`.
- **Admin:** que lo reciba una multisig de Squads cuando vayamos a mainnet.
- **Auditoría externa:** recomendada antes de mainnet con plata real.
