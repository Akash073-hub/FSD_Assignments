import React, { useEffect } from "react";
import { useLocation } from "react-router-dom";
import "./NotFoundPage.css";

export default function NotFoundPage() {
  const location = useLocation();
  const host = window.location.hostname || "localhost";
  const port = window.location.port || (window.location.protocol === "https:" ? "443" : "80");

  useEffect(() => {
    const previousTitle = document.title;
    document.title = "404 Not Found";
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <div className="nf-classic">
      <h1>404 Not Found</h1>
      <p>The requested URL {location.pathname} was not found on this server.</p>
      <hr />
      <address>FindHub Portal Server at {host} Port {port}</address>
    </div>
  );
}
