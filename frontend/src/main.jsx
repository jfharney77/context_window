import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import { installSessionFetch } from './session.js'
import './styles.css'

// Tag every /api/ fetch with this tab's session id so multiple tabs visualize
// different state files without clobbering each other on the backend.
installSessionFetch()

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
