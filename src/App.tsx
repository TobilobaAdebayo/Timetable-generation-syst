import { useEffect, useState } from 'react';
import { DepartmentOfficerDashboard } from './components/DepartmentOfficerDashboard';
import { OfficerLoginPage } from './components/OfficerLoginPage';
import { SchoolOfficerDashboard } from './components/SchoolOfficerDashboard';
import { StudentLandingPage } from './components/StudentLandingPage';
import { Button } from './components/ui/button';
import { Toaster } from './components/ui/sonner';
import { supabase } from './lib/supabase';

type AppView = 'student' | 'admin-login' | 'dadmin-login' | 'officer-dashboard';

function normalizePath(pathname: string): string {
  const cleaned = pathname.replace(/\/+$/, '');
  return cleaned === '' ? '/' : cleaned.toLowerCase();
}

function getInitialView(): AppView {
  const path = typeof window !== 'undefined' ? normalizePath(window.location.pathname) : '/';
  const savedEmail = localStorage.getItem('userEmail');
  const savedRole = localStorage.getItem('userRole');

  if (path === '/admin') {
    if (savedEmail && savedRole === 'school-officer') return 'officer-dashboard';
    return 'admin-login';
  }
  if (path === '/dadmin') {
    if (savedEmail && savedRole === 'department-officer') return 'officer-dashboard';
    return 'dadmin-login';
  }
  if (savedEmail && (savedRole === 'school-officer' || savedRole === 'department-officer')) {
    const stored = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('currentView') : null;
    if (stored === 'officer-dashboard') return 'officer-dashboard';
  }
  return 'student';
}

export default function App() {
  const [currentView, setCurrentView] = useState<AppView>(getInitialView);
  const [userEmail, setUserEmail] = useState<string | null>(() => {
    return localStorage.getItem('userEmail') || null;
  });
  const [userRole, setUserRole] = useState<string | null>(() => {
    return localStorage.getItem('userRole') || null;
  });
  const [userDepartment, setUserDepartment] = useState<string | null>(() => {
    return localStorage.getItem('userDepartment') || null;
  });

  // Sync view when browser navigates via back/forward
  useEffect(() => {
    const handlePopState = () => {
      setCurrentView(getInitialView());
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Test Supabase connection
  useEffect(() => {
    const fetchData = async () => {
      const { data, error } = await supabase
        .from('departments')
        .select('*')

      console.log(data, error)
    }

    fetchData()
  }, [])

  const handleOfficerLogin = (email: string, role: string, department: string) => {
    console.log('Login handler called:', { email, role, department });
    localStorage.setItem('userEmail', email);
    localStorage.setItem('userRole', role);
    localStorage.setItem('userDepartment', department);
    sessionStorage.setItem('currentView', 'officer-dashboard');
    setUserEmail(email);
    setUserRole(role);
    setUserDepartment(department);
    setCurrentView('officer-dashboard');

    const targetPath = role === 'department-officer' ? '/dadmin' : '/admin';
    if (normalizePath(window.location.pathname) !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }

    // Show which dashboard is being loaded
    if (role === 'school-officer') {
      console.log('Redirecting to School Officer Dashboard');
    } else if (role === 'department-officer') {
      console.log('Redirecting to Department Officer Dashboard');
    }
  };

  const handleLogout = () => {
    const prevRole = userRole;
    localStorage.removeItem('userEmail');
    localStorage.removeItem('userRole');
    localStorage.removeItem('userDepartment');
    sessionStorage.removeItem('currentView');
    setUserEmail(null);
    setUserRole(null);
    setUserDepartment(null);
    if (prevRole === 'department-officer') {
      window.history.pushState({}, '', '/dadmin');
      setCurrentView('dadmin-login');
    } else if (prevRole === 'school-officer') {
      window.history.pushState({}, '', '/admin');
      setCurrentView('admin-login');
    } else {
      window.history.pushState({}, '', '/');
      setCurrentView('student');
    }
  };

  const handleBackToStudent = () => {
    sessionStorage.setItem('currentView', 'student');
    window.history.pushState({}, '', '/');
    setCurrentView('student');
  };

  // Persist current view on change so refresh keeps the same page
  useEffect(() => {
    sessionStorage.setItem('currentView', currentView);
  }, [currentView]);

  return (
    <div className="min-h-screen bg-slate-50">
      <Toaster position="top-right" />

      {currentView === 'student' && (
        <StudentLandingPage />
      )}

      {currentView === 'admin-login' && (
        <OfficerLoginPage
          expectedRole="school-officer"
          onLogin={handleOfficerLogin}
          onBackToHome={handleBackToStudent}
        />
      )}

      {currentView === 'dadmin-login' && (
        <OfficerLoginPage
          expectedRole="department-officer"
          onLogin={handleOfficerLogin}
          onBackToHome={handleBackToStudent}
        />
      )}

      {currentView === 'officer-dashboard' && userRole === 'school-officer' && userEmail && (
        <SchoolOfficerDashboard
          userEmail={userEmail}
          onLogout={handleLogout}
        />
      )}

      {currentView === 'officer-dashboard' && userRole === 'department-officer' && userEmail && (
        <DepartmentOfficerDashboard
          userEmail={userEmail}
          userDepartment={userDepartment || ''}
          onLogout={handleLogout}
        />
      )}

      {currentView === 'officer-dashboard' && !userRole && (
        <div className="min-h-screen flex items-center justify-center">
          <div className="text-center">
            <h2 className="text-2xl font-bold text-red-600 mb-4">Error: No Role Assigned</h2>
            <p className="text-slate-600 mb-4">Unable to determine user role</p>
            <Button onClick={handleLogout}>Back to Login</Button>
          </div>
        </div>
      )}

      {currentView === 'officer-dashboard' && userRole && userRole !== 'school-officer' && userRole !== 'department-officer' && (
        <div className="min-h-screen flex items-center justify-center">
          <div className="text-center">
            <h2 className="text-2xl font-bold text-red-600 mb-4">Error: Unknown Role</h2>
            <p className="text-slate-600 mb-4">Role: {userRole}</p>
            <Button onClick={handleLogout}>Back to Login</Button>
          </div>
        </div>
      )}
    </div>
  );
}