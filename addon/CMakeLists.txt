cmake_minimum_required(VERSION 3.15)
project(weivel_addon C)

set(NODE_API_HEADERS_DIR "" CACHE PATH "The node-api-headers package the lockfile pins")
set(WEIVEL_STANDARD_SOURCE_DIR "" CACHE PATH "The standard checkout whose headers declare the engine's tables")
set(WEIVEL_CORE_SOURCE_DIR "" CACHE PATH "The core checkout the standard's headers include")
foreach(required NODE_API_HEADERS_DIR WEIVEL_STANDARD_SOURCE_DIR WEIVEL_CORE_SOURCE_DIR)
    if(NOT EXISTS ${${required}})
        message(FATAL_ERROR "${required} is not set to a directory")
    endif()
endforeach()

add_library(weivel_addon MODULE bounded_end.c call_memory.c detached.c heard_definitions.c process_end.c weivel_addon.c)
set_target_properties(weivel_addon PROPERTIES PREFIX "" SUFFIX ".node" C_STANDARD 11 C_VISIBILITY_PRESET hidden
    LIBRARY_OUTPUT_DIRECTORY ${PROJECT_BINARY_DIR}/bin LIBRARY_OUTPUT_DIRECTORY_RELEASE ${PROJECT_BINARY_DIR}/bin/Release)
target_include_directories(weivel_addon PRIVATE ${NODE_API_HEADERS_DIR}/include ${WEIVEL_STANDARD_SOURCE_DIR}/include
    ${WEIVEL_CORE_SOURCE_DIR}/include)
target_compile_definitions(weivel_addon PRIVATE NAPI_VERSION=8)

if(MSVC)
    # Node-API lives in whichever executable loads the addon, not always node.exe: resolved through a delay-load hook.
    if(CMAKE_SIZEOF_VOID_P EQUAL 8)
        set(machine x64)
    else()
        set(machine x86)
    endif()
    set(import_library ${PROJECT_BINARY_DIR}/node_api.lib)
    add_custom_command(OUTPUT ${import_library}
        COMMAND ${CMAKE_AR} /nologo /def:${NODE_API_HEADERS_DIR}/def/node_api.def /out:${import_library} /machine:${machine}
        DEPENDS ${NODE_API_HEADERS_DIR}/def/node_api.def)
    add_custom_target(node_api_import_library DEPENDS ${import_library})
    add_dependencies(weivel_addon node_api_import_library)
    target_sources(weivel_addon PRIVATE delay_load_hook.c)
    target_link_libraries(weivel_addon PRIVATE ${import_library} delayimp)
    target_link_options(weivel_addon PRIVATE /DELAYLOAD:NODE.EXE)
    target_compile_options(weivel_addon PRIVATE /W4 /WX)
elseif(APPLE)
    target_link_options(weivel_addon PRIVATE -undefined dynamic_lookup)
    target_compile_options(weivel_addon PRIVATE -Wall -Wextra -Werror)
else()
    target_compile_options(weivel_addon PRIVATE -Wall -Wextra -Werror)
    target_link_libraries(weivel_addon PRIVATE pthread ${CMAKE_DL_LIBS})
endif()
