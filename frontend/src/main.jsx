import "./polyfills.js";
import { installTapSounds } from "./lib/sfx.js";
import { installTabBot } from "./lib/tabBot.js";
import { createRoot } from "react-dom/client";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  Link,
} from "@tanstack/react-router";
import LandingPage from "./components/brand/LandingPage";
import TradePage from "./routes/trade";
import PortfolioPage from "./routes/profile";
import LeaderboardPage from "./routes/ranking";
import HousePage from "./routes/house";
import HelpPage from "./routes/help";
import TermsPage from "./routes/terms";
import PointsPage from "./routes/points";
import { captureReferral } from "./lib/referrals";
import { captureCall } from "./lib/calls";

// An invite link (?ref=…) is kept until the invited wallet connects and accepts it; a call link (?call=…) until the
// person signs in.
captureReferral();
captureCall();
import AgentsPage from "./routes/agents";
import AdminPage from "./routes/admin";
import { ProductUIProvider, Shell, Panel } from "./components/product/ProductUI";
import AccessGate from "./components/product/AccessGate";
import { TradingSessionProvider } from "./context/TradingSession";
import { ThemeProvider } from "./components/dream/ThemeProvider";
import "./index.css";

// Landing and terminal share a client-side router.
const root = createRootRoute({
  component: () => (
    <ThemeProvider><TradingSessionProvider>
      <AccessGate>
        <ProductUIProvider>
          <Outlet />
        </ProductUIProvider>
      </AccessGate>
    </TradingSessionProvider></ThemeProvider>
  ),
});
const routes = root.addChildren([
  createRoute({ getParentRoute: () => root, path: "/house", component: HousePage }),
  createRoute({ getParentRoute: () => root, path: "/por", component: HousePage }),
  createRoute({ getParentRoute: () => root, path: "/profile", component: PortfolioPage }),
  createRoute({ getParentRoute: () => root, path: "/points", component: PointsPage }),
  createRoute({ getParentRoute: () => root, path: "/agents", component: AgentsPage }),
  createRoute({ getParentRoute: () => root, path: "/help", component: HelpPage }),
  createRoute({ getParentRoute: () => root, path: "/docs", component: HelpPage }),
  createRoute({ getParentRoute: () => root, path: "/terms", component: TermsPage }),
  createRoute({ getParentRoute: () => root, path: "/privacy", component: TermsPage }),
  createRoute({ getParentRoute: () => root, path: "/u/$username", component: PortfolioPage }),
  createRoute({ getParentRoute: () => root, path: "/", component: LandingPage }),
  createRoute({ getParentRoute: () => root, path: "/trade", component: TradePage }),
  createRoute({ getParentRoute: () => root, path: "/portfolio", component: PortfolioPage }),
  createRoute({ getParentRoute: () => root, path: "/leaderboard", component: LeaderboardPage }),
  createRoute({ getParentRoute: () => root, path: "/admin", component: AdminPage }),
]);
// Unknown paths stay inside the app: header, theme and a way back to trading.
const NotFound = () => (
  <Shell dashboard="not-found">
    <Panel title="Page not found" className="pm-not-found">
      <p>There's nothing at this address.</p>
      <Link to="/trade" className="luna-btn luna-btn-active">Back to trading</Link>
    </Panel>
  </Shell>
);
const router = createRouter({ routeTree: routes, scrollRestoration: true, defaultNotFoundComponent: NotFound });
installTapSounds();
installTabBot();
createRoot(document.getElementById("root")).render(<RouterProvider router={router} />);

import "./sky-controls.css";

import "./explore.css";

import "./focus.css";

import "./nocturne.css";

import "./eastern-violet.css";

import "./product.css";

import "./original-ui.css";

import "./dashboard.css";

import "./desk-layout.css";

import "./wordmark-motion.css";

import "./desk-dashboards.css";

import "./live-trading.css";

import "./dream.css";
import "./dream-theme.css";
import "./docs.css";
import "./tradrbot-app.css";
