cmake_minimum_required(VERSION 3.15)
project(weivel_waits C)

set(WEIVEL_DESCRIBE "" CACHE FILEPATH "The standard's weivel-describe, which writes the library's contract from its header")
set(WEIVEL_STANDARD_SOURCE_DIR "" CACHE PATH "The standard checkout whose headers the library includes")
set(WEIVEL_CORE_SOURCE_DIR "" CACHE PATH "The core checkout the standard's headers include")
foreach(required WEIVEL_DESCRIBE WEIVEL_STANDARD_SOURCE_DIR WEIVEL_CORE_SOURCE_DIR)
    if(NOT EXISTS ${${required}})
        message(FATAL_ERROR "${required} is not set to anything there is")
    endif()
endforeach()

set(header ${CMAKE_CURRENT_SOURCE_DIR}/waits.h)
set(contracts ${CMAKE_CURRENT_BINARY_DIR}/waits.contracts)
set(text ${CMAKE_CURRENT_BINARY_DIR}/waits_text.c)
add_custom_command(OUTPUT ${text}
    COMMAND ${WEIVEL_DESCRIBE} --text ${contracts} --contract waits-desk --definition waits_desk
        --answered-by waits_desk_definition ${header}
    COMMAND ${WEIVEL_DESCRIBE} --embed ${text} ${contracts} waits_contracts WAITS_API ${header}
    DEPENDS ${WEIVEL_DESCRIBE} ${header} VERBATIM)

add_library(weivel_waits SHARED waits.c ${text})
target_include_directories(weivel_waits PRIVATE ${CMAKE_CURRENT_SOURCE_DIR} ${WEIVEL_STANDARD_SOURCE_DIR}/include
    ${WEIVEL_CORE_SOURCE_DIR}/include)
set_target_properties(weivel_waits PROPERTIES C_STANDARD 11 C_VISIBILITY_PRESET hidden
    RUNTIME_OUTPUT_DIRECTORY ${PROJECT_BINARY_DIR}/bin LIBRARY_OUTPUT_DIRECTORY ${PROJECT_BINARY_DIR}/bin)
if(MSVC)
    target_compile_options(weivel_waits PRIVATE /W4 /WX)
else()
    find_package(Threads REQUIRED)
    target_compile_options(weivel_waits PRIVATE -Wall -Wextra -Werror)
    target_link_libraries(weivel_waits PRIVATE Threads::Threads)
endif()
