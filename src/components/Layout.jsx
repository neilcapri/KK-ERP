import { useEffect, useState } from 'react'
import { Outlet, NavLink, useNavigate } from 'react-router-dom'
import { isOutdated, onOutdated } from '../lib/versionCheck'
import { useAuth } from '../context/AuthContext'
import ChatWidget from './ChatWidget'

const navItems = [
  { to: '/', icon: '⚡', label: 'Dashboard', roles: ['admin','kitchen','analyst','dispatch'] },
  { to: '/inventory', icon: '📦', label: 'Inventory', roles: ['admin','kitchen','analyst','dispatch'] },
  { to: '/production', icon: '🏭', label: 'Production', roles: ['admin','analyst','kitchen'] },
  { to: '/dispatch', icon: '📋', label: 'Dispatch', roles: ['admin','kitchen','analyst','dispatch'] },
  { to: '/sourcing', icon: '📥', label: 'Sourcing', roles: ['admin','kitchen','analyst','dispatch'] },
  { to: '/trace', icon: '🔎', label: 'Trace', roles: ['admin','kitchen'] },
  { to: '/activity', icon: '🕐', label: 'Activity', roles: ['admin','kitchen','analyst','dispatch'] },
  { to: '/reports', icon: '📊', label: 'Reports', roles: ['admin','analyst'] },
  { to: '/time-tracking', icon: '⏱', label: 'Time Tracking', roles: ['admin','kitchen','staff'] },
  { to: '/orders', icon: '🛒', label: 'Orders', roles: ['admin','kitchen'] },
  { to: '/expenses', icon: '💰', label: 'Expenses', roles: ['admin'] },
  { to: '/costing', icon: '🧮', label: 'Product Costing', roles: ['admin'] },
  { to: '/recipes', icon: '📖', label: 'Recipes (BOM)', roles: ['admin'] },
  { to: '/storemap', icon: '🗺️', label: 'Store Map', roles: ['admin','kitchen'] },
  { to: '/invoicing', icon: '💵', label: 'Invoicing', roles: ['admin'] },
]

export default function Layout() {
  const { profile, signOut, isAdmin } = useAuth()
  const navigate = useNavigate()
  const visibleItems = navItems.filter(item => item.roles.includes(profile?.role))
  // Shown when a newer version of the app has been deployed (lib/versionCheck.js).
  const [outdated, setOutdated] = useState(isOutdated())
  useEffect(() => onOutdated(setOutdated), [])

  async function handleSignOut() {
    await signOut()
    navigate('/login')
  }

  return (
    <div className="app-layout">
      {/* Desktop Sidebar */}
      <aside className="sidebar">
        <div className="sidebar-logo">
          <h1>KK ERP</h1>
          <p>Konscious Kitchen</p>
        </div>
        <nav className="sidebar-nav">
          {visibleItems.map(item => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) => 'nav-item ' + (isActive ? 'active' : '')}
            >
              <span className="nav-icon">{item.icon}</span>
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-footer">
          <div className="sidebar-user">
            <strong>{profile?.name || 'User'}</strong>
            {profile?.role?.toUpperCase()}
          </div>
          <button className="btn btn-secondary btn-sm btn-full" onClick={handleSignOut}>Sign Out</button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="main-content">
        {outdated && (
          <div style={{ position: 'sticky', top: 0, zIndex: 1000, background: '#E79B81', color: '#223824', padding: '10px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, fontSize: 13, fontWeight: 600 }}>
            <span>A new version of KK ERP is available. Reload before saving anything — saves are blocked on the old version.</span>
            <button onClick={() => window.location.reload()} style={{ background: '#223824', color: '#E3DDD1', border: 'none', borderRadius: 4, padding: '6px 14px', cursor: 'pointer', fontWeight: 700 }}>Reload</button>
          </div>
        )}
        <Outlet />
      </div>

      {/* Mobile Bottom Nav */}
      <nav className="bottom-nav">
        {visibleItems.map(item => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.to === '/'}
            className={({ isActive }) => 'bnav-item ' + (isActive ? 'active' : '')}
          >
            <span className="bi">{item.icon}</span>
            {item.label}
          </NavLink>
        ))}
        <button className="bnav-item" onClick={handleSignOut} style={{ background: 'none', border: 'none', cursor: 'pointer' }}>
          <span className="bi">🚪</span>
          Sign Out
        </button>
      </nav>

      {/* AI Chat Widget */}
      <ChatWidget />
    </div>
  )
}
